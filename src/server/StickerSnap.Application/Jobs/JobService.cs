using StickerSnap.Application.Account;
using StickerSnap.Application.Packs;
using StickerSnap.Application.Projects;
using StickerSnap.Application.Publish;
using StickerSnap.Core.Account;
using StickerSnap.Core.Errors;
using StickerSnap.Core.Jobs;
using StickerSnap.Core.Projects;

namespace StickerSnap.Application.Jobs;

/// <summary>
/// /api/v1/jobs (contract, group jobs): checks a request against its project before the job is
/// queued, and again before «Повторить». An export and a publication go by the revision saved
/// last, so a stale one is revision_conflict; a preview's segment must keep the scene's rules; a
/// publication needs a linked account and a plan Telegram would accept (<see cref="PublishPlans"/>).
/// </summary>
public sealed class JobService(IJobQueue queue, IProjectService projects, IPackService packs, IAccountService account)
    : IJobService
{
    /// <inheritdoc/>
    public async Task<Job> CreateAsync(JobRequest request, CancellationToken cancellationToken)
    {
        var project = (await projects.GetAsync(request.ProjectId, cancellationToken)).Project;
        if (request is JobRequest.Output output) request = output with { AcceptedSource = project.Source };
        await CheckAsync(request, project, request.SegmentIds, cancellationToken);
        return queue.Enqueue(request);
    }

    /// <inheritdoc/>
    public IReadOnlyList<Job> List() => queue.List();

    /// <inheritdoc/>
    public Job Get(string id) => queue.Get(id);

    /// <inheritdoc/>
    public Job Cancel(string id) => queue.Cancel(id);

    /// <inheritdoc/>
    public async Task<Job> RetryAsync(string id, CancellationToken cancellationToken)
    {
        var job = queue.Get(id);
        if (job.CanRetry)
        {
            // What was sent stays sent: only the rest counts against the pack's room
            var undone = job.Items.Where(item => item.State != JobItemState.Done).Select(item => item.SegmentId).ToList();
            var request = queue.RequestOf(id);
            var project = (await projects.GetAsync(request.ProjectId, cancellationToken)).Project;
            await CheckAsync(request, project, undone, cancellationToken);
        }
        return queue.Retry(id);
    }

    /// <param name="segmentIds">The segments the job will do: all of them, or those a retry does again</param>
    private async Task CheckAsync(JobRequest request, Project project, IReadOnlyList<string> segmentIds, CancellationToken cancellationToken)
    {
        if (request is JobRequest.Output output) output.EnsureCurrent(project);
        switch (request)
        {
            case JobRequest.Preview preview:
                CheckSegment(preview.Segment, project);
                break;
            case JobRequest.Export export:
                CheckSegmentIds(export.SegmentIds, "segmentIds", project);
                break;
            case JobRequest.Publish publish:
                CheckSegmentIds(publish.SegmentIds, "items", project);
                await CheckPublishAsync(publish, segmentIds, project, cancellationToken);
                break;
        }
    }

    private async Task CheckPublishAsync(
        JobRequest.Publish publish, IReadOnlyList<string> segmentIds, Project project, CancellationToken cancellationToken)
    {
        if (await account.GetAsync(cancellationToken) is not (AccountLink.Linked or AccountLink.Failed))
            throw new AppException(ErrorCode.AccountNotLinked, "No Telegram account is linked: packs are made on its behalf");

        var known = (await packs.ListAsync(cancellationToken))
            .FirstOrDefault(pack => string.Equals(pack.Name, publish.Target.PackName, StringComparison.OrdinalIgnoreCase));
        PublishPlans.For(publish, [.. segmentIds], project, known);
    }

    /// <summary>The segments of the job exist in the saved scene, each once.</summary>
    private static void CheckSegmentIds(IReadOnlyList<string> ids, string field, Project project)
    {
        var fields = new Dictionary<string, string[]>();
        if (ids.Count == 0) fields[field] = ["empty"];

        var saved = project.Scene.Segments.Select(segment => segment.Id).ToHashSet(StringComparer.Ordinal);
        var seen = new HashSet<string>(StringComparer.Ordinal);
        for (var i = 0; i < ids.Count; i++)
        {
            if (!saved.Contains(ids[i])) fields[$"{field}[{i}]"] = ["unknown"];
            else if (!seen.Add(ids[i])) fields[$"{field}[{i}]"] = ["duplicate"];
        }

        if (fields.Count > 0)
            throw new AppException(ErrorCode.BadRequest, $"The job's segments do not match project {project.Id}")
            {
                Fields = fields,
            };
    }

    /// <summary>A preview's segment keeps the rules of a saved one: inside the source, a whole-pixel crop.</summary>
    private static void CheckSegment(Segment segment, Project project)
    {
        var alone = project.Scene with { Segments = [segment] };
        var problems = SceneValidator.Validate(alone, project.Source.Media);
        if (problems.Count == 0) return;

        throw new AppException(ErrorCode.BadRequest, $"The segment breaks {problems.Count} rule(s)")
        {
            Fields = problems
                .GroupBy(problem => problem.Field.Replace("segments[0]", "segment", StringComparison.Ordinal))
                .ToDictionary(group => group.Key, group => group.Select(problem => problem.Rule).ToArray()),
        };
    }
}
