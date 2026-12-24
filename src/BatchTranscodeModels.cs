using System;
using System.Collections.Generic;

namespace Jellyfin.Plugin.TranscodeDownloader
{
    /// <summary>
    /// Request body for <c>POST /TranscodeDownloader/BatchJobs</c>.
    /// </summary>
    public class CreateBatchJobRequest
    {
        public string Title { get; set; } = string.Empty;

        public string ZipFileName { get; set; } = string.Empty;

        public string CodecLabel { get; set; } = string.Empty;

        public List<CreateBatchJobItemRequest> Items { get; set; } = new List<CreateBatchJobItemRequest>();
    }

    /// <summary>
    /// One episode inside a <see cref="CreateBatchJobRequest"/>.
    /// </summary>
    public class CreateBatchJobItemRequest
    {
        public Guid ItemId { get; set; }

        public string? MediaSourceId { get; set; }

        public int VideoBitrate { get; set; }

        public string VideoCodec { get; set; } = "h264";

        public string AudioCodec { get; set; } = "aac";

        public int? AudioStreamIndex { get; set; }

        public string EntryPath { get; set; } = string.Empty;

        public string DisplayName { get; set; } = string.Empty;

        public long EstimatedBytes { get; set; }
    }

    /// <summary>
    /// Status snapshot returned by the batch job endpoints.
    /// </summary>
    public class BatchJobStatusDto
    {
        public string JobId { get; set; } = string.Empty;

        public string Title { get; set; } = string.Empty;

        public string ZipFileName { get; set; } = string.Empty;

        public string CodecLabel { get; set; } = string.Empty;

        public string Status { get; set; } = "queued";

        public int TotalEpisodes { get; set; }

        public int CompletedEpisodes { get; set; }

        public int FailedEpisodes { get; set; }

        public int CurrentEpisodeIndex { get; set; }

        public string? CurrentEpisodeName { get; set; }

        public long CurrentEpisodeBytes { get; set; }

        public long CurrentEpisodeEstimatedBytes { get; set; }

        public long TotalBytesWritten { get; set; }

        public long TotalEstimatedBytes { get; set; }

        public long ZipSizeBytes { get; set; }

        public string? DownloadToken { get; set; }

        public string? ErrorMessage { get; set; }

        public DateTime CreatedAtUtc { get; set; }

        public DateTime? CompletedAtUtc { get; set; }
    }
}
