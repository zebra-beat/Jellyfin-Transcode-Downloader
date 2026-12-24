using System;
using System.Collections.Generic;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
using MediaBrowser.Common.Configuration;
using MediaBrowser.Controller.MediaEncoding;
using MediaBrowser.Model.Configuration;
using MediaBrowser.Model.Entities;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.TranscodeDownloader
{
    /// <summary>
    /// Serves the embedded Transcode Downloader client script, its string bundles, and the
    /// server's codec capabilities.
    /// The script and strings are anonymous — the browser loads them via a plain script/fetch
    /// with no API token. The codec endpoint exposes server encoding configuration and requires
    /// a login, so <c>[AllowAnonymous]</c> is applied per action rather than to the class: a
    /// class-level <c>[AllowAnonymous]</c> would override the action-level <c>[Authorize]</c>.
    /// </summary>
    [ApiController]
    [Route("TranscodeDownloader")]
    public class TranscodeDownloaderController : ControllerBase
    {
        private const string ResourcePrefix = "Jellyfin.Plugin.TranscodeDownloader.web.";

        private static readonly HashSet<string> SupportedLocales = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
        {
            "en-us", "de", "fr", "es", "zh-cn", "nl"
        };

        /// <summary>
        /// Video codecs the download UI offers, in display order: the value sent as
        /// <c>VideoCodec</c>, the software encoder Jellyfin falls back to, and the prefix of the
        /// hardware encoder name (<c>{prefix}_{accel}</c>, e.g. <c>hevc_nvenc</c>).
        /// </summary>
        private static readonly (string Codec, string SoftwareEncoder, string HardwarePrefix)[] VideoCodecs =
        {
            ("h264", "libx264", "h264"),
            ("hevc", "libx265", "hevc"),
            ("av1", "libsvtav1", "av1"),
        };

        /// <summary>Audio codecs the download UI offers, in display order.</summary>
        private static readonly string[] AudioCodecs = { "aac", "opus" };

        /// <summary>Guards the one-shot capability log line (0 = not yet logged).</summary>
        private static int _capabilitiesLogged;

        private readonly IMediaEncoder _mediaEncoder;
        private readonly IConfigurationManager _configurationManager;
        private readonly BatchTranscodeManager _batchManager;
        private readonly ILogger<TranscodeDownloaderController> _logger;

        public TranscodeDownloaderController(
            IMediaEncoder mediaEncoder,
            IConfigurationManager configurationManager,
            BatchTranscodeManager batchManager,
            ILogger<TranscodeDownloaderController> logger)
        {
            _mediaEncoder = mediaEncoder;
            _configurationManager = configurationManager;
            _batchManager = batchManager;
            _logger = logger;
        }

        /// <summary>
        /// GET /TranscodeDownloader/ClientScript — returns the embedded plugin.js.
        /// </summary>
        [HttpGet("ClientScript")]
        [AllowAnonymous]
        [ProducesResponseType(StatusCodes.Status200OK)]
        [ProducesResponseType(StatusCodes.Status404NotFound)]
        [Produces("application/javascript")]
        public ActionResult GetClientScript()
        {
            var stream = typeof(TranscodeDownloaderController).Assembly
                .GetManifestResourceStream(ResourcePrefix + "plugin.js");

            if (stream is null) return NotFound();

            return File(stream, "application/javascript");
        }

        /// <summary>
        /// GET /TranscodeDownloader/strings/{locale}.json — returns the translation bundle for the given locale.
        /// Supported locales: en-us, de, fr, es, zh-cn, nl.
        /// </summary>
        [HttpGet("strings/{locale}.json")]
        [AllowAnonymous]
        [ProducesResponseType(StatusCodes.Status200OK)]
        [ProducesResponseType(StatusCodes.Status404NotFound)]
        [Produces("application/json")]
        public ActionResult GetStrings(string locale)
        {
            if (!SupportedLocales.Contains(locale)) return NotFound();

            var stream = typeof(TranscodeDownloaderController).Assembly
                .GetManifestResourceStream(ResourcePrefix + "strings." + locale + ".json");

            if (stream is null) return NotFound();

            return File(stream, "application/json");
        }

        /// <summary>
        /// GET /TranscodeDownloader/Codecs — reports which video/audio codecs this server can
        /// actually encode with, and which the administrator permits.
        /// </summary>
        [HttpGet("Codecs")]
        [Authorize]
        [ProducesResponseType(StatusCodes.Status200OK)]
        [Produces("application/json")]
        public ActionResult<CodecCapabilitiesDto> GetCodecs()
        {
            var options = _configurationManager.GetEncodingOptions();

            var result = new CodecCapabilitiesDto
            {
                VideoCodecs = VideoCodecs
                    .Select(c => ResolveVideoCodec(c.Codec, c.SoftwareEncoder, c.HardwarePrefix, options))
                    .ToList(),
                AudioCodecs = AudioCodecs.Select(ResolveAudioCodec).ToList(),
            };

            // Logged once per process so support tickets can be diagnosed from the server log.
            if (Interlocked.Exchange(ref _capabilitiesLogged, 1) == 0)
            {
                _logger.LogInformation(
                    "[TranscodeDownloader] Codec capabilities (hwaccel={HardwareAcceleration}, hwEncoding={HardwareEncoding}): {Capabilities}",
                    options.HardwareAccelerationType,
                    options.EnableHardwareEncoding,
                    Describe(result));
            }

            return result;
        }

        /// <summary>
        /// POST /TranscodeDownloader/BatchJobs — queues a background server-side batch transcode
        /// job that writes all completed episodes into one uncompressed ZIP64 archive.
        /// </summary>
        [HttpPost("BatchJobs")]
        [Authorize]
        [ProducesResponseType(StatusCodes.Status200OK)]
        [ProducesResponseType(StatusCodes.Status400BadRequest)]
        [ProducesResponseType(StatusCodes.Status401Unauthorized)]
        [Produces("application/json")]
        public ActionResult<BatchJobStatusDto> CreateBatchJob([FromBody] CreateBatchJobRequest request)
        {
            var authToken = ResolveAuthToken();
            if (string.IsNullOrWhiteSpace(authToken))
            {
                return Unauthorized(new { error = "Authentication token missing from request." });
            }

            var ownerUserId = ResolveOwnerUserId();
            try
            {
                return Ok(_batchManager.CreateJob(ownerUserId, authToken, request));
            }
            catch (ArgumentException ex)
            {
                return BadRequest(new { error = ex.Message });
            }
            catch (InvalidOperationException ex)
            {
                return BadRequest(new { error = ex.Message });
            }
        }

        /// <summary>
        /// GET /TranscodeDownloader/BatchJobs — lists batch ZIP jobs belonging to the caller.
        /// </summary>
        [HttpGet("BatchJobs")]
        [Authorize]
        [ProducesResponseType(StatusCodes.Status200OK)]
        [Produces("application/json")]
        public ActionResult<IReadOnlyList<BatchJobStatusDto>> GetBatchJobs()
        {
            return Ok(_batchManager.GetJobsForUser(ResolveOwnerUserId()));
        }

        /// <summary>
        /// GET /TranscodeDownloader/BatchJobs/{jobId} — gets status of a single batch ZIP job.
        /// </summary>
        [HttpGet("BatchJobs/{jobId}")]
        [Authorize]
        [ProducesResponseType(StatusCodes.Status200OK)]
        [ProducesResponseType(StatusCodes.Status404NotFound)]
        [Produces("application/json")]
        public ActionResult<BatchJobStatusDto> GetBatchJob(string jobId)
        {
            var job = _batchManager.GetJobForUser(jobId, ResolveOwnerUserId());
            if (job is null) return NotFound();
            return Ok(job);
        }

        /// <summary>
        /// DELETE /TranscodeDownloader/BatchJobs/{jobId} — cancels and deletes a batch ZIP job.
        /// </summary>
        [HttpDelete("BatchJobs/{jobId}")]
        [Authorize]
        [ProducesResponseType(StatusCodes.Status204NoContent)]
        [ProducesResponseType(StatusCodes.Status404NotFound)]
        public ActionResult DeleteBatchJob(string jobId)
        {
            if (!_batchManager.TryDeleteJob(jobId, ResolveOwnerUserId()))
            {
                return NotFound();
            }

            return NoContent();
        }

        /// <summary>
        /// GET /TranscodeDownloader/BatchJobs/{jobId}/Download — streams the completed ZIP archive
        /// via native browser download. Authorized by a per-job 256-bit download token so direct
        /// browser links work without Jellyfin 12.2+ header requirements.
        /// </summary>
        [HttpGet("BatchJobs/{jobId}/Download")]
        [AllowAnonymous]
        [ProducesResponseType(StatusCodes.Status200OK)]
        [ProducesResponseType(StatusCodes.Status404NotFound)]
        public ActionResult DownloadBatchJob(string jobId, [FromQuery] string? token)
        {
            if (!_batchManager.TryAcquireDownload(jobId, token, out var zipPath, out var zipFileName, out var release))
            {
                return NotFound();
            }

            Response.OnCompleted(() =>
            {
                release();
                return Task.CompletedTask;
            });

            return PhysicalFile(zipPath, "application/zip", zipFileName, enableRangeProcessing: true);
        }

        private string ResolveOwnerUserId()
        {
            var claim = User.Claims.FirstOrDefault(c =>
                string.Equals(c.Type, "Jellyfin-UserId", StringComparison.OrdinalIgnoreCase))?.Value;
            if (!string.IsNullOrWhiteSpace(claim))
            {
                return claim;
            }

            return !string.IsNullOrWhiteSpace(User.Identity?.Name)
                ? User.Identity.Name
                : "anonymous";
        }

        private string? ResolveAuthToken()
        {
            var claim = User.Claims.FirstOrDefault(c =>
                string.Equals(c.Type, "Jellyfin-Token", StringComparison.OrdinalIgnoreCase))?.Value;
            if (!string.IsNullOrWhiteSpace(claim))
            {
                return claim;
            }

            var header = Request.Headers["X-Emby-Token"].FirstOrDefault();
            if (!string.IsNullOrWhiteSpace(header))
            {
                return header;
            }

            var query = Request.Query["api_key"].FirstOrDefault();
            if (!string.IsNullOrWhiteSpace(query))
            {
                return query;
            }

            return null;
        }

        /// <summary>
        /// Mirrors <c>EncodingHelper.GetH26xOrAv1Encoder</c>: a hardware encoder is used only when
        /// hardware acceleration is configured, hardware encoding is enabled, and FFmpeg has it;
        /// otherwise the software encoder is used. Jellyfin returns that software encoder
        /// *without* probing it, which is why the probe happens here — an unprobed missing encoder
        /// means the request is accepted and the transcode then dies mid-stream.
        /// </summary>
        private CodecCapabilityDto ResolveVideoCodec(string codec, string softwareEncoder, string hardwarePrefix, EncodingOptions options)
        {
            var allowedByAdmin = IsAllowedByAdmin(codec, options);
            var accel = options.HardwareAccelerationType;

            if (accel != HardwareAccelerationType.none && options.EnableHardwareEncoding)
            {
                var hardwareEncoder = hardwarePrefix + "_" + accel.ToString().ToLowerInvariant();
                if (SupportsEncoder(hardwareEncoder))
                {
                    return new CodecCapabilityDto
                    {
                        Codec = codec,
                        Encoder = hardwareEncoder,
                        IsHardware = true,
                        IsSupported = true,
                        IsAllowedByAdmin = allowedByAdmin,
                    };
                }
            }

            return new CodecCapabilityDto
            {
                Codec = codec,
                Encoder = softwareEncoder,
                IsHardware = false,
                IsSupported = SupportsEncoder(softwareEncoder),
                IsAllowedByAdmin = allowedByAdmin,
            };
        }

        /// <summary>
        /// Mirrors <c>EncodingHelper.GetAudioEncoder</c>. There is no administrator toggle for
        /// audio codecs, so availability is purely an FFmpeg question.
        /// </summary>
        private CodecCapabilityDto ResolveAudioCodec(string codec)
        {
            var encoder = codec switch
            {
                "aac" => SupportsEncoder("libfdk_aac") ? "libfdk_aac" : "aac",
                "opus" => "libopus",
                _ => codec,
            };

            return new CodecCapabilityDto
            {
                Codec = codec,
                Encoder = encoder,
                IsHardware = false,
                IsSupported = SupportsEncoder(encoder),
                IsAllowedByAdmin = true,
            };
        }

        /// <summary>
        /// Probes FFmpeg for an encoder. Treats a probe failure (e.g. FFmpeg not yet validated)
        /// as "unavailable" rather than failing the whole request.
        /// </summary>
        private bool SupportsEncoder(string encoder)
        {
            try
            {
                return _mediaEncoder.SupportsEncoder(encoder);
            }
            catch (Exception ex)
            {
                _logger.LogWarning(ex, "[TranscodeDownloader] Could not probe FFmpeg encoder {Encoder}", encoder);
                return false;
            }
        }

        private static bool IsAllowedByAdmin(string codec, EncodingOptions options) => codec switch
        {
            "hevc" => options.AllowHevcEncoding,
            "av1" => options.AllowAv1Encoding,
            _ => true,
        };

        private static string Describe(CodecCapabilitiesDto capabilities) => string.Join(
            ", ",
            capabilities.VideoCodecs.Concat(capabilities.AudioCodecs).Select(c => string.Concat(
                c.Codec,
                "=",
                c.Encoder,
                c.IsHardware ? " (hw" : " (sw",
                c.IsSupported ? ", available" : ", missing",
                c.IsAllowedByAdmin ? ")" : ", disabled by admin)")));
    }
}
