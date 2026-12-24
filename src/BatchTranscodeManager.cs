using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Diagnostics.CodeAnalysis;
using System.IO;
using System.IO.Compression;
using System.Linq;
using System.Net;
using System.Net.Http;
using System.Net.Security;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using MediaBrowser.Common.Configuration;
using MediaBrowser.Controller;
using MediaBrowser.Model.Configuration;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.TranscodeDownloader
{
    /// <summary>
    /// Runs background season/show transcode jobs on the server, writing every completed
    /// episode into a single uncompressed ZIP64 archive (Store mode) so the browser can
    /// save the entire batch with one native download instead of dozens of save prompts.
    /// </summary>
    public sealed class BatchTranscodeManager : IHostedService, IDisposable
    {
        private const int MaxEpisodesPerJob = 500;
        private const int MaxJobsPerUser = 10;
        private const int MinVideoBitrate = 100_000;
        private const int MaxVideoBitrate = 400_000_000;
        private const int StreamBufferSize = 64 * 1024;
        private static readonly TimeSpan JobRetention = TimeSpan.FromHours(2);
        private static readonly TimeSpan CleanupInterval = TimeSpan.FromMinutes(10);
        private static readonly TimeSpan StopEncodingTimeout = TimeSpan.FromSeconds(10);

        private static readonly HashSet<string> AllowedVideoCodecs = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
        {
            "h264", "hevc", "av1"
        };

        private static readonly HashSet<string> AllowedAudioCodecs = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
        {
            "aac", "opus"
        };

        private static readonly Regex MediaSourceIdPattern = new Regex("^[A-Za-z0-9_-]{1,128}$", RegexOptions.Compiled);

        private static readonly char[] ExtraInvalidChars = { '<', '>', ':', '"', '/', '\\', '|', '?', '*' };

        private readonly IServerApplicationHost _serverApplicationHost;
        private readonly IConfigurationManager _configurationManager;
        private readonly ILogger<BatchTranscodeManager> _logger;
        private readonly HttpClient _httpClient;
        private readonly SemaphoreSlim _transcodeGate = new SemaphoreSlim(1, 1);
        private readonly ConcurrentDictionary<string, BatchJob> _jobs = new ConcurrentDictionary<string, BatchJob>(StringComparer.Ordinal);
        private readonly object _createLock = new object();
        private Timer? _cleanupTimer;
        private bool _disposed;

        public BatchTranscodeManager(
            IServerApplicationHost serverApplicationHost,
            IConfigurationManager configurationManager,
            ILogger<BatchTranscodeManager> logger)
        {
            _serverApplicationHost = serverApplicationHost;
            _configurationManager = configurationManager;
            _logger = logger;

            var handler = new HttpClientHandler
            {
                ServerCertificateCustomValidationCallback = (message, _, _, errors) =>
                {
                    if (errors == SslPolicyErrors.None)
                    {
                        return true;
                    }

                    var host = message.RequestUri?.Host;
                    if (string.IsNullOrEmpty(host))
                    {
                        return false;
                    }

                    if (string.Equals(host, "localhost", StringComparison.OrdinalIgnoreCase))
                    {
                        return true;
                    }

                    var unbracketed = host.Trim('[', ']');
                    return IPAddress.TryParse(unbracketed, out var ip) && IPAddress.IsLoopback(ip);
                }
            };

            _httpClient = new HttpClient(handler)
            {
                // Long software/4K transcodes easily exceed HttpClient's 100s default timeout.
                Timeout = Timeout.InfiniteTimeSpan
            };
        }

        public Task StartAsync(CancellationToken cancellationToken)
        {
            var rootDir = GetBatchRootDirectory();
            try
            {
                if (Directory.Exists(rootDir))
                {
                    foreach (var dir in Directory.GetDirectories(rootDir))
                    {
                        TryDeleteDirectory(dir);
                    }
                }
            }
            catch (Exception ex)
            {
                _logger.LogWarning(ex, "[TranscodeDownloader] Could not clean orphaned batch directories under {RootDir}", rootDir);
            }

            _cleanupTimer = new Timer(CleanupExpiredJobs, null, CleanupInterval, CleanupInterval);
            return Task.CompletedTask;
        }

        public async Task StopAsync(CancellationToken cancellationToken)
        {
            _cleanupTimer?.Change(Timeout.InfiniteTimeSpan, Timeout.InfiniteTimeSpan);

            var snapshot = _jobs.Values.ToList();
            var workers = new List<Task>();

            foreach (var job in snapshot)
            {
                job.DeleteAfterUse = true;
                try
                {
                    job.Cts.Cancel();
                }
                catch (ObjectDisposedException)
                {
                }

                if (job.WorkerTask is not null)
                {
                    workers.Add(job.WorkerTask);
                }
            }

            if (workers.Count > 0)
            {
                try
                {
                    await Task.WhenAny(Task.WhenAll(workers), Task.Delay(TimeSpan.FromSeconds(3), CancellationToken.None))
                        .ConfigureAwait(false);
                }
                catch
                {
                    // Best-effort shutdown wait.
                }
            }

            foreach (var job in snapshot)
            {
                TryDeleteDirectory(job.DirectoryPath);
            }
        }

        public BatchJobStatusDto CreateJob(string ownerUserId, string authToken, CreateBatchJobRequest request)
        {
            if (request is null)
            {
                throw new ArgumentException("Request body is required.");
            }

            if (string.IsNullOrWhiteSpace(authToken))
            {
                throw new ArgumentException("Authentication token is required.");
            }

            if (request.Items is null || request.Items.Count == 0)
            {
                throw new ArgumentException("At least one episode is required.");
            }

            if (request.Items.Count > MaxEpisodesPerJob)
            {
                throw new ArgumentException($"A single batch job cannot exceed {MaxEpisodesPerJob} episodes.");
            }

            var validatedItems = ValidateAndSanitizeItems(request.Items);
            var zipFileName = SanitizeZipFileName(request.ZipFileName);
            var title = string.IsNullOrWhiteSpace(request.Title)
                ? Path.GetFileNameWithoutExtension(zipFileName)
                : request.Title.Trim();
            if (title.Length > 200)
            {
                title = title.Substring(0, 200);
            }

            var codecLabel = (request.CodecLabel ?? string.Empty).Trim();
            if (codecLabel.Length > 120)
            {
                codecLabel = codecLabel.Substring(0, 120);
            }

            var jobId = Convert.ToHexString(RandomNumberGenerator.GetBytes(16)).ToLowerInvariant();
            var downloadToken = Convert.ToHexString(RandomNumberGenerator.GetBytes(32)).ToLowerInvariant();
            var rootDir = GetBatchRootDirectory();
            var directoryPath = Path.Combine(rootDir, jobId);

            var job = new BatchJob(
                jobId,
                ownerUserId,
                authToken,
                downloadToken,
                title,
                zipFileName,
                codecLabel,
                directoryPath,
                validatedItems);

            lock (_createLock)
            {
                var userJobs = _jobs.Values
                    .Where(j => string.Equals(j.OwnerUserId, ownerUserId, StringComparison.Ordinal))
                    .OrderBy(j => j.CreatedAtUtc)
                    .ToList();

                while (userJobs.Count >= MaxJobsPerUser)
                {
                    var evictable = userJobs.FirstOrDefault(j => j.IsTerminal && Volatile.Read(ref j.ActiveDownloads) == 0);
                    if (evictable is null)
                    {
                        throw new InvalidOperationException("Maximum number of active batch jobs reached. Cancel or remove an existing job first.");
                    }

                    if (_jobs.TryRemove(evictable.JobId, out _))
                    {
                        evictable.DeleteAfterUse = true;
                        TryDeleteDirectory(evictable.DirectoryPath);
                        evictable.DisposeCts();
                    }

                    userJobs.Remove(evictable);
                }

                _jobs[job.JobId] = job;
            }

            job.WorkerTask = Task.Run(() => ProcessJobAsync(job));
            _logger.LogInformation(
                "[TranscodeDownloader] Queued batch ZIP job {JobId} ({Count} episodes, {ZipFileName})",
                job.JobId,
                job.Items.Count,
                job.ZipFileName);

            return job.ToDto();
        }

        public IReadOnlyList<BatchJobStatusDto> GetJobsForUser(string ownerUserId)
        {
            return _jobs.Values
                .Where(j => string.Equals(j.OwnerUserId, ownerUserId, StringComparison.Ordinal))
                .OrderByDescending(j => j.CreatedAtUtc)
                .Select(j => j.ToDto())
                .ToList();
        }

        public BatchJobStatusDto? GetJobForUser(string jobId, string ownerUserId)
        {
            if (!_jobs.TryGetValue(jobId, out var job))
            {
                return null;
            }

            if (!string.Equals(job.OwnerUserId, ownerUserId, StringComparison.Ordinal))
            {
                return null;
            }

            return job.ToDto();
        }

        public bool TryDeleteJob(string jobId, string ownerUserId)
        {
            if (!_jobs.TryGetValue(jobId, out var job))
            {
                return false;
            }

            if (!string.Equals(job.OwnerUserId, ownerUserId, StringComparison.Ordinal))
            {
                return false;
            }

            lock (job.StateLock)
            {
                job.DeleteAfterUse = true;
            }

            _jobs.TryRemove(jobId, out _);

            if (!job.IsTerminal)
            {
                try
                {
                    job.Cts.Cancel();
                }
                catch (ObjectDisposedException)
                {
                }
            }
            else if (Volatile.Read(ref job.ActiveDownloads) <= 0)
            {
                TryDeleteDirectory(job.DirectoryPath);
                job.DisposeCts();
            }

            return true;
        }

        public bool TryAcquireDownload(
            string jobId,
            string? token,
            [NotNullWhen(true)] out string? zipPath,
            [NotNullWhen(true)] out string? zipFileName,
            [NotNullWhen(true)] out Action? release)
        {
            zipPath = null;
            zipFileName = null;
            release = null;

            if (string.IsNullOrEmpty(token) || !_jobs.TryGetValue(jobId, out var job))
            {
                return false;
            }

            if (!FixedTimeEqualsUtf8(job.DownloadToken, token))
            {
                return false;
            }

            lock (job.StateLock)
            {
                if (job.DeleteAfterUse
                    || !string.Equals(job.Status, "completed", StringComparison.Ordinal)
                    || string.IsNullOrEmpty(job.ZipFilePath)
                    || !File.Exists(job.ZipFilePath))
                {
                    return false;
                }

                Interlocked.Increment(ref job.ActiveDownloads);
                zipPath = job.ZipFilePath;
                zipFileName = job.ZipFileName;
                release = () => ReleaseDownload(job);
                return true;
            }
        }

        private void ReleaseDownload(BatchJob job)
        {
            var remaining = Interlocked.Decrement(ref job.ActiveDownloads);
            if (remaining <= 0 && job.DeleteAfterUse)
            {
                TryDeleteDirectory(job.DirectoryPath);
                job.DisposeCts();
            }
        }

        public void Dispose()
        {
            if (_disposed)
            {
                return;
            }

            _disposed = true;
            _cleanupTimer?.Dispose();
            _httpClient.Dispose();
            _transcodeGate.Dispose();

            foreach (var job in _jobs.Values)
            {
                job.DisposeCts();
            }
        }

        private async Task ProcessJobAsync(BatchJob job)
        {
            var ct = job.Cts.Token;
            var gateAcquired = false;

            try
            {
                await _transcodeGate.WaitAsync(ct).ConfigureAwait(false);
                gateAcquired = true;

                ct.ThrowIfCancellationRequested();

                lock (job.StateLock)
                {
                    job.Status = "running";
                }

                Directory.CreateDirectory(job.DirectoryPath);
                var zipPath = Path.Combine(job.DirectoryPath, "archive.zip");
                var localBaseUrl = ResolveLoopbackBaseUrl();
                var buffer = new byte[StreamBufferSize];

                // Keep ZipArchive + FileStream in an inner using block so both handles are closed
                // and flushed before any catch block deletes job.DirectoryPath.
                using (var zipFileStream = new FileStream(zipPath, FileMode.Create, FileAccess.Write, FileShare.None, StreamBufferSize, useAsync: true))
                using (var archive = new ZipArchive(zipFileStream, ZipArchiveMode.Create, leaveOpen: false, entryNameEncoding: Encoding.UTF8))
                {
                    for (var i = 0; i < job.Items.Count; i++)
                    {
                        ct.ThrowIfCancellationRequested();

                        var item = job.Items[i];
                        var playSessionId = Convert.ToHexString(RandomNumberGenerator.GetBytes(16)).ToLowerInvariant();
                        var deviceId = $"transcode-downloader-{playSessionId}";
                        var epTempPath = Path.Combine(job.DirectoryPath, $"ep_{i}.mp4.tmp");

                        job.CurrentEpisodeIndex = i + 1;
                        job.CurrentEpisodeName = item.DisplayName;
                        job.CurrentEpisodeEstimatedBytes = item.EstimatedBytes;
                        Interlocked.Exchange(ref job.CurrentEpisodeBytes, 0);

                        try
                        {
                            var mediaSourceId = Uri.EscapeDataString(item.MediaSourceId);
                            var escapedDeviceId = Uri.EscapeDataString(deviceId);
                            var escapedToken = Uri.EscapeDataString(job.AuthToken);
                            var audioStreamParam = item.AudioStreamIndex.HasValue
                                ? $"&AudioStreamIndex={item.AudioStreamIndex.Value}"
                                : string.Empty;

                            var streamUrl =
                                $"{localBaseUrl}/Videos/{item.ItemId:N}/stream.mp4" +
                                $"?MediaSourceId={mediaSourceId}" +
                                $"&VideoBitrate={item.VideoBitrate}" +
                                $"&VideoCodec={item.VideoCodec}" +
                                $"&AudioCodec={item.AudioCodec}" +
                                "&MaxAudioChannels=2" +
                                "&allowVideoStreamCopy=false" +
                                "&allowAudioStreamCopy=false" +
                                "&Static=false" +
                                $"&PlaySessionId={playSessionId}" +
                                $"&DeviceId={escapedDeviceId}" +
                                audioStreamParam +
                                $"&api_key={escapedToken}";

                            using var req = new HttpRequestMessage(HttpMethod.Get, streamUrl);
                            AttachAuthHeaders(req, job.AuthToken, deviceId);

                            using var res = await _httpClient.SendAsync(req, HttpCompletionOption.ResponseHeadersRead, ct).ConfigureAwait(false);
                            if (!res.IsSuccessStatusCode)
                            {
                                throw new HttpRequestException($"Transcode endpoint returned HTTP {(int)res.StatusCode} ({res.ReasonPhrase}).");
                            }

                            long bytesWritten = 0;
                            using (var responseStream = await res.Content.ReadAsStreamAsync(ct).ConfigureAwait(false))
                            using (var epStream = new FileStream(epTempPath, FileMode.Create, FileAccess.Write, FileShare.None, StreamBufferSize, useAsync: true))
                            {
                                int read;
                                while ((read = await responseStream.ReadAsync(buffer.AsMemory(0, buffer.Length), ct).ConfigureAwait(false)) > 0)
                                {
                                    await epStream.WriteAsync(buffer.AsMemory(0, read), ct).ConfigureAwait(false);
                                    bytesWritten += read;
                                    Interlocked.Exchange(ref job.CurrentEpisodeBytes, bytesWritten);
                                }
                            }

                            if (bytesWritten <= 0)
                            {
                                throw new InvalidDataException("Transcode produced no data.");
                            }

                            ct.ThrowIfCancellationRequested();

                            var entry = archive.CreateEntry(item.EntryPath, CompressionLevel.NoCompression);
                            using (var entryStream = entry.Open())
                            using (var epReadStream = new FileStream(epTempPath, FileMode.Open, FileAccess.Read, FileShare.Read, StreamBufferSize, useAsync: true))
                            {
                                await epReadStream.CopyToAsync(entryStream, StreamBufferSize, ct).ConfigureAwait(false);
                            }

                            Interlocked.Increment(ref job.CompletedEpisodes);
                            Interlocked.Add(ref job.TotalBytesWritten, bytesWritten);
                        }
                        catch (OperationCanceledException) when (ct.IsCancellationRequested)
                        {
                            throw;
                        }
                        catch (Exception ex)
                        {
                            _logger.LogWarning(
                                ex,
                                "[TranscodeDownloader] Batch job {JobId}: failed episode {Index}/{Total} ({Name})",
                                job.JobId,
                                i + 1,
                                job.Items.Count,
                                item.DisplayName);
                            Interlocked.Increment(ref job.FailedEpisodes);
                        }
                        finally
                        {
                            await StopActiveEncodingAsync(localBaseUrl, deviceId, playSessionId, job.AuthToken).ConfigureAwait(false);
                            TryDeleteFile(epTempPath);
                        }
                    }
                }

                ct.ThrowIfCancellationRequested();

                if (Volatile.Read(ref job.CompletedEpisodes) == 0)
                {
                    lock (job.StateLock)
                    {
                        job.Status = "failed";
                        job.ErrorMessage = "All episodes failed to transcode.";
                        job.CompletedAtUtc = DateTime.UtcNow;
                    }

                    TryDeleteDirectory(job.DirectoryPath);
                    return;
                }

                var zipSize = new FileInfo(zipPath).Length;
                lock (job.StateLock)
                {
                    if (job.DeleteAfterUse)
                    {
                        job.Status = "cancelled";
                        job.CompletedAtUtc = DateTime.UtcNow;
                    }
                    else
                    {
                        job.ZipFilePath = zipPath;
                        job.ZipSizeBytes = zipSize;
                        job.Status = "completed";
                        job.CompletedAtUtc = DateTime.UtcNow;
                        job.CurrentEpisodeName = null;
                        Interlocked.Exchange(ref job.CurrentEpisodeBytes, 0);
                        job.CurrentEpisodeEstimatedBytes = 0;
                    }
                }

                if (job.DeleteAfterUse)
                {
                    TryDeleteDirectory(job.DirectoryPath);
                }
                else
                {
                    _logger.LogInformation(
                        "[TranscodeDownloader] Completed batch ZIP job {JobId}: {Completed}/{Total} episodes, {Bytes} bytes",
                        job.JobId,
                        job.CompletedEpisodes,
                        job.Items.Count,
                        zipSize);
                }
            }
            catch (OperationCanceledException)
            {
                lock (job.StateLock)
                {
                    job.Status = "cancelled";
                    job.CompletedAtUtc = DateTime.UtcNow;
                }

                TryDeleteDirectory(job.DirectoryPath);
                _logger.LogInformation("[TranscodeDownloader] Cancelled batch ZIP job {JobId}", job.JobId);
            }
            catch (Exception ex)
            {
                _logger.LogError(ex, "[TranscodeDownloader] Batch ZIP job {JobId} failed unexpectedly", job.JobId);
                lock (job.StateLock)
                {
                    job.Status = "failed";
                    job.ErrorMessage = ex.Message;
                    job.CompletedAtUtc = DateTime.UtcNow;
                }

                TryDeleteDirectory(job.DirectoryPath);
            }
            finally
            {
                if (gateAcquired)
                {
                    _transcodeGate.Release();
                }

                if (job.DeleteAfterUse && Volatile.Read(ref job.ActiveDownloads) <= 0)
                {
                    TryDeleteDirectory(job.DirectoryPath);
                    job.DisposeCts();
                }
            }
        }

        private async Task StopActiveEncodingAsync(string localBaseUrl, string deviceId, string playSessionId, string authToken)
        {
            try
            {
                using var timeoutCts = new CancellationTokenSource(StopEncodingTimeout);
                var stopUrl =
                    $"{localBaseUrl}/Videos/ActiveEncodings" +
                    $"?deviceId={Uri.EscapeDataString(deviceId)}" +
                    $"&playSessionId={Uri.EscapeDataString(playSessionId)}" +
                    $"&api_key={Uri.EscapeDataString(authToken)}";

                using var req = new HttpRequestMessage(HttpMethod.Delete, stopUrl);
                AttachAuthHeaders(req, authToken, deviceId);
                using var _ = await _httpClient.SendAsync(req, timeoutCts.Token).ConfigureAwait(false);
            }
            catch (Exception ex)
            {
                _logger.LogWarning(ex, "[TranscodeDownloader] Failed to stop server transcode for session {PlaySessionId}", playSessionId);
            }
        }

        private string ResolveLoopbackBaseUrl()
        {
            var requireHttps = false;
            try
            {
                var networkConfig = _configurationManager.GetConfiguration("network");
                var prop = networkConfig?.GetType().GetProperty("RequireHttps");
                if (prop?.GetValue(networkConfig) is bool b)
                {
                    requireHttps = b;
                }
            }
            catch
            {
                // Ignore reflection errors and fall back to HTTP loopback.
            }

            if (requireHttps && _serverApplicationHost.ListenWithHttps)
            {
                return _serverApplicationHost.GetLocalApiUrl("127.0.0.1", Uri.UriSchemeHttps, _serverApplicationHost.HttpsPort);
            }

            try
            {
                var localUrl = _serverApplicationHost.GetApiUrlForLocalAccess(IPAddress.Loopback, allowHttps: false);
                if (!string.IsNullOrWhiteSpace(localUrl))
                {
                    return localUrl.TrimEnd('/');
                }
            }
            catch
            {
                // Fall back to explicit 127.0.0.1 HTTP port.
            }

            return _serverApplicationHost.GetLocalApiUrl("127.0.0.1", Uri.UriSchemeHttp, _serverApplicationHost.HttpPort);
        }

        private string GetBatchRootDirectory()
        {
            var encodingOptions = _configurationManager.GetEncodingOptions();
            var rootTemp = !string.IsNullOrWhiteSpace(encodingOptions?.TranscodingTempPath)
                ? encodingOptions.TranscodingTempPath
                : _configurationManager.CommonApplicationPaths.TempDirectory;
            return Path.Combine(rootTemp, "transcode-downloader-batches");
        }

        private void CleanupExpiredJobs(object? state)
        {
            var cutoff = DateTime.UtcNow - JobRetention;
            foreach (var job in _jobs.Values)
            {
                if (!job.IsTerminal || job.CompletedAtUtc is null || job.CompletedAtUtc > cutoff)
                {
                    continue;
                }

                if (Volatile.Read(ref job.ActiveDownloads) > 0)
                {
                    continue;
                }

                if (_jobs.TryRemove(job.JobId, out _))
                {
                    job.DeleteAfterUse = true;
                    TryDeleteDirectory(job.DirectoryPath);
                    job.DisposeCts();
                }
            }
        }

        private static List<ValidatedBatchItem> ValidateAndSanitizeItems(List<CreateBatchJobItemRequest> rawItems)
        {
            var result = new List<ValidatedBatchItem>(rawItems.Count);
            var usedPaths = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

            foreach (var raw in rawItems)
            {
                if (raw.ItemId == Guid.Empty)
                {
                    throw new ArgumentException("Each batch item must include a valid ItemId.");
                }

                var videoCodec = (raw.VideoCodec ?? string.Empty).Trim().ToLowerInvariant();
                if (!AllowedVideoCodecs.Contains(videoCodec))
                {
                    throw new ArgumentException($"Unsupported video codec '{raw.VideoCodec}'.");
                }

                var audioCodec = (raw.AudioCodec ?? string.Empty).Trim().ToLowerInvariant();
                if (!AllowedAudioCodecs.Contains(audioCodec))
                {
                    throw new ArgumentException($"Unsupported audio codec '{raw.AudioCodec}'.");
                }

                if (raw.VideoBitrate < MinVideoBitrate || raw.VideoBitrate > MaxVideoBitrate)
                {
                    throw new ArgumentException($"VideoBitrate {raw.VideoBitrate} is out of allowed range ({MinVideoBitrate}..{MaxVideoBitrate}).");
                }

                if (raw.AudioStreamIndex.HasValue && raw.AudioStreamIndex.Value < 0)
                {
                    throw new ArgumentException("AudioStreamIndex cannot be negative.");
                }

                var mediaSourceId = !string.IsNullOrWhiteSpace(raw.MediaSourceId) && MediaSourceIdPattern.IsMatch(raw.MediaSourceId)
                    ? raw.MediaSourceId
                    : raw.ItemId.ToString("N");

                var entryPath = DeduplicateEntryPath(SanitizeEntryPath(raw.EntryPath, raw.ItemId), usedPaths);
                var displayName = string.IsNullOrWhiteSpace(raw.DisplayName)
                    ? Path.GetFileName(entryPath)
                    : raw.DisplayName.Trim();
                if (displayName.Length > 200)
                {
                    displayName = displayName.Substring(0, 200);
                }

                result.Add(new ValidatedBatchItem
                {
                    ItemId = raw.ItemId,
                    MediaSourceId = mediaSourceId,
                    VideoBitrate = raw.VideoBitrate,
                    VideoCodec = videoCodec,
                    AudioCodec = audioCodec,
                    AudioStreamIndex = raw.AudioStreamIndex,
                    EntryPath = entryPath,
                    DisplayName = displayName,
                    EstimatedBytes = Math.Max(0, raw.EstimatedBytes),
                });
            }

            return result;
        }

        private static string SanitizeZipFileName(string? rawName)
        {
            var name = Path.GetFileName((rawName ?? string.Empty).Replace('\\', '/')).Trim();
            name = SanitizeSegment(name, 160);
            if (string.IsNullOrEmpty(name) || name == "." || name == "..")
            {
                return "transcode-batch.zip";
            }

            if (!name.EndsWith(".zip", StringComparison.OrdinalIgnoreCase))
            {
                name += ".zip";
            }

            return name;
        }

        private static string SanitizeEntryPath(string? rawPath, Guid itemId)
        {
            var rawSegments = (rawPath ?? string.Empty)
                .Split(new[] { '/', '\\' }, StringSplitOptions.RemoveEmptyEntries)
                .Select(s => s.Trim())
                .Where(s => !string.IsNullOrEmpty(s) && s != "." && s != "..")
                .ToList();

            if (rawSegments.Count == 0)
            {
                return $"{itemId:N}.mp4";
            }

            string? folder = null;
            string fileName;
            if (rawSegments.Count >= 2)
            {
                folder = SanitizeSegment(rawSegments[0], 80);
                fileName = SanitizeSegment(rawSegments[rawSegments.Count - 1], 160);
            }
            else
            {
                fileName = SanitizeSegment(rawSegments[0], 160);
            }

            if (string.IsNullOrEmpty(fileName) || fileName == "." || fileName == "..")
            {
                fileName = $"{itemId:N}.mp4";
            }
            else if (!fileName.EndsWith(".mp4", StringComparison.OrdinalIgnoreCase))
            {
                fileName += ".mp4";
            }

            if (!string.IsNullOrEmpty(folder) && folder != "." && folder != "..")
            {
                return $"{folder}/{fileName}";
            }

            return fileName;
        }

        private static string DeduplicateEntryPath(string entryPath, HashSet<string> usedPaths)
        {
            if (usedPaths.Add(entryPath))
            {
                return entryPath;
            }

            var slashIdx = entryPath.LastIndexOf('/');
            var dir = slashIdx >= 0 ? entryPath.Substring(0, slashIdx + 1) : string.Empty;
            var file = slashIdx >= 0 ? entryPath.Substring(slashIdx + 1) : entryPath;
            var dotIdx = file.LastIndexOf('.');
            var stem = dotIdx > 0 ? file.Substring(0, dotIdx) : file;
            var ext = dotIdx > 0 ? file.Substring(dotIdx) : ".mp4";

            var counter = 2;
            while (true)
            {
                var candidate = $"{dir}{stem} ({counter}){ext}";
                if (usedPaths.Add(candidate))
                {
                    return candidate;
                }

                counter++;
            }
        }

        private static string SanitizeSegment(string value, int maxLength)
        {
            if (string.IsNullOrEmpty(value))
            {
                return string.Empty;
            }

            var invalid = Path.GetInvalidFileNameChars();
            var sb = new StringBuilder(value.Length);
            foreach (var ch in value)
            {
                if (Array.IndexOf(invalid, ch) >= 0 || Array.IndexOf(ExtraInvalidChars, ch) >= 0 || ch < 32)
                {
                    sb.Append('_');
                }
                else
                {
                    sb.Append(ch);
                }
            }

            var sanitized = sb.ToString().Trim().TrimEnd('.');
            if (sanitized.Length > maxLength)
            {
                var dotIdx = sanitized.LastIndexOf('.');
                if (dotIdx > 0 && sanitized.Length - dotIdx <= 5)
                {
                    var ext = sanitized.Substring(dotIdx);
                    sanitized = sanitized.Substring(0, Math.Max(1, maxLength - ext.Length)).TrimEnd() + ext;
                }
                else
                {
                    sanitized = sanitized.Substring(0, maxLength).TrimEnd();
                }
            }

            return sanitized;
        }

        private static void AttachAuthHeaders(HttpRequestMessage request, string authToken, string deviceId)
        {
            request.Headers.TryAddWithoutValidation("X-Emby-Token", authToken);
            var safeToken = authToken.Replace("\"", string.Empty);
            request.Headers.TryAddWithoutValidation(
                "Authorization",
                $"MediaBrowser Client=\"TranscodeDownloader\", Device=\"ServerBatch\", DeviceId=\"{deviceId}\", Version=\"1.0\", Token=\"{safeToken}\"");
        }

        private static bool FixedTimeEqualsUtf8(string expected, string actual)
        {
            var expectedBytes = Encoding.UTF8.GetBytes(expected);
            var actualBytes = Encoding.UTF8.GetBytes(actual);
            if (expectedBytes.Length != actualBytes.Length)
            {
                return false;
            }

            return CryptographicOperations.FixedTimeEquals(expectedBytes, actualBytes);
        }

        private void TryDeleteFile(string path)
        {
            try
            {
                if (File.Exists(path))
                {
                    File.Delete(path);
                }
            }
            catch (Exception ex)
            {
                _logger.LogWarning(ex, "[TranscodeDownloader] Could not delete temp file {Path}", path);
            }
        }

        private void TryDeleteDirectory(string path)
        {
            try
            {
                if (Directory.Exists(path))
                {
                    Directory.Delete(path, recursive: true);
                }
            }
            catch (Exception ex)
            {
                _logger.LogWarning(ex, "[TranscodeDownloader] Could not delete batch directory {Path}", path);
            }
        }

        private sealed class ValidatedBatchItem
        {
            public Guid ItemId { get; set; }

            public string MediaSourceId { get; set; } = string.Empty;

            public int VideoBitrate { get; set; }

            public string VideoCodec { get; set; } = string.Empty;

            public string AudioCodec { get; set; } = string.Empty;

            public int? AudioStreamIndex { get; set; }

            public string EntryPath { get; set; } = string.Empty;

            public string DisplayName { get; set; } = string.Empty;

            public long EstimatedBytes { get; set; }
        }

        private sealed class BatchJob
        {
            private int _ctsDisposed;

            public BatchJob(
                string jobId,
                string ownerUserId,
                string authToken,
                string downloadToken,
                string title,
                string zipFileName,
                string codecLabel,
                string directoryPath,
                List<ValidatedBatchItem> items)
            {
                JobId = jobId;
                OwnerUserId = ownerUserId;
                AuthToken = authToken;
                DownloadToken = downloadToken;
                Title = title;
                ZipFileName = zipFileName;
                CodecLabel = codecLabel;
                DirectoryPath = directoryPath;
                Items = items;
                TotalEstimatedBytes = items.Sum(i => i.EstimatedBytes);
                CreatedAtUtc = DateTime.UtcNow;
                Cts = new CancellationTokenSource();
            }

            public object StateLock { get; } = new object();

            public string JobId { get; }

            public string OwnerUserId { get; }

            public string AuthToken { get; }

            public string DownloadToken { get; }

            public string Title { get; }

            public string ZipFileName { get; }

            public string CodecLabel { get; }

            public string DirectoryPath { get; }

            public List<ValidatedBatchItem> Items { get; }

            public long TotalEstimatedBytes { get; }

            public DateTime CreatedAtUtc { get; }

            public CancellationTokenSource Cts { get; }

            public Task? WorkerTask { get; set; }

            public string Status { get; set; } = "queued";

            public int CompletedEpisodes;

            public int FailedEpisodes;

            public int CurrentEpisodeIndex { get; set; }

            public string? CurrentEpisodeName { get; set; }

            public long CurrentEpisodeBytes;

            public long CurrentEpisodeEstimatedBytes { get; set; }

            public long TotalBytesWritten;

            public long ZipSizeBytes { get; set; }

            public string? ZipFilePath { get; set; }

            public string? ErrorMessage { get; set; }

            public DateTime? CompletedAtUtc { get; set; }

            public bool DeleteAfterUse { get; set; }

            public int ActiveDownloads;

            public bool IsTerminal
            {
                get
                {
                    lock (StateLock)
                    {
                        return string.Equals(Status, "completed", StringComparison.Ordinal)
                            || string.Equals(Status, "failed", StringComparison.Ordinal)
                            || string.Equals(Status, "cancelled", StringComparison.Ordinal);
                    }
                }
            }

            public void DisposeCts()
            {
                if (Interlocked.Exchange(ref _ctsDisposed, 1) == 0)
                {
                    Cts.Dispose();
                }
            }

            public BatchJobStatusDto ToDto()
            {
                lock (StateLock)
                {
                    return new BatchJobStatusDto
                    {
                        JobId = JobId,
                        Title = Title,
                        ZipFileName = ZipFileName,
                        CodecLabel = CodecLabel,
                        Status = Status,
                        TotalEpisodes = Items.Count,
                        CompletedEpisodes = Volatile.Read(ref CompletedEpisodes),
                        FailedEpisodes = Volatile.Read(ref FailedEpisodes),
                        CurrentEpisodeIndex = CurrentEpisodeIndex,
                        CurrentEpisodeName = CurrentEpisodeName,
                        CurrentEpisodeBytes = Interlocked.Read(ref CurrentEpisodeBytes),
                        CurrentEpisodeEstimatedBytes = CurrentEpisodeEstimatedBytes,
                        TotalBytesWritten = Interlocked.Read(ref TotalBytesWritten),
                        TotalEstimatedBytes = TotalEstimatedBytes,
                        ZipSizeBytes = ZipSizeBytes,
                        DownloadToken = string.Equals(Status, "completed", StringComparison.Ordinal) ? DownloadToken : null,
                        ErrorMessage = ErrorMessage,
                        CreatedAtUtc = CreatedAtUtc,
                        CompletedAtUtc = CompletedAtUtc,
                    };
                }
            }
        }
    }
}
