using StickerSnap.Core.Errors;
using StickerSnap.Core.Jobs;
using StickerSnap.Core.Packs;
using StickerSnap.Core.Projects;

namespace StickerSnap.Application.Jobs;

/// <summary>What POST /api/v1/jobs asks for (contract, JobRequest): a job over segments of one project.</summary>
public abstract record JobRequest(Guid ProjectId)
{
    public abstract JobKind Kind { get; }

    /// <summary>The segments, one item of the job each, in this order.</summary>
    public abstract IReadOnlyList<string> SegmentIds { get; }

    /// <summary>«Точное превью» (3c D): a draft of the segment as the editor has it, saved or not.</summary>
    public sealed record Preview(Guid ProjectId, Segment Segment) : JobRequest(ProjectId)
    {
        public override JobKind Kind => JobKind.Preview;

        public override IReadOnlyList<string> SegmentIds => [Segment.Id];
    }

    /// <summary>Replacing a video's source does not advance the scene revision. Keep both for every run.</summary>
    public abstract record Output(Guid ProjectId, int Revision) : JobRequest(ProjectId)
    {
        /// <summary>Set by the server when accepting the request, never by the client or a retry.</summary>
        internal ProjectSource? AcceptedSource { get; init; }

        internal void EnsureCurrent(Project project)
        {
            if (project.Revision != Revision)
                throw new AppException(
                    ErrorCode.RevisionConflict,
                    $"Project {project.Id} is at revision {project.Revision}, the job was asked for {Revision}");
            if (project.Source != AcceptedSource)
                throw new AppException(ErrorCode.RevisionConflict, $"The video of project {project.Id} changed after the job was requested");
        }
    }

    /// <summary>«Экспорт WEBM» of saved segments, by the revision the SPA saved last.</summary>
    public sealed record Export(Guid ProjectId, int Revision, IReadOnlyList<string> SegmentIds) : Output(ProjectId, Revision)
    {
        public override JobKind Kind => JobKind.Export;

        public override IReadOnlyList<string> SegmentIds { get; } = SegmentIds;
    }

    /// <summary>Saved segments sent to a pack, by the revision the SPA saved last.</summary>
    public sealed record Publish(Guid ProjectId, int Revision, IReadOnlyList<PublishItem> Items, PublishTarget Target)
        : Output(ProjectId, Revision)
    {
        public override JobKind Kind => JobKind.Publish;

        public override IReadOnlyList<string> SegmentIds => [.. Items.Select(item => item.SegmentId)];
    }
}

/// <summary>A segment to publish, with its emoji (1–20).</summary>
/// <param name="Replace">The sticker it takes the place of, keeping its position</param>
public sealed record PublishItem(string SegmentId, IReadOnlyList<string> Emoji, StickerRef? Replace);

/// <summary>Where a publication goes: a pack of the user's or a new one.</summary>
public abstract record PublishTarget
{
    private PublishTarget()
    {
    }

    /// <summary>The whole name of the pack the stickers go to.</summary>
    public abstract string PackName { get; }

    public sealed record Existing(string Pack) : PublishTarget
    {
        public override string PackName => Pack;
    }

    /// <param name="Name">The link, without _by_ and the bot's name</param>
    public sealed record New(string Title, string Name, PackKind Type) : PublishTarget
    {
        public override string PackName => PackNames.Full(Name);
    }
}
