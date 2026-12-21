using System.Net.Http.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using MediaBrowser.Common.Configuration;
using MediaBrowser.Common.Plugins;
using MediaBrowser.Controller;
using MediaBrowser.Controller.Plugins;
using MediaBrowser.Controller.Providers;
using MediaBrowser.Controller.Subtitles;
using MediaBrowser.Model.Entities;
using MediaBrowser.Model.Providers;
using Microsoft.Extensions.DependencyInjection;

namespace HomeSubtitles;

public sealed class Plugin : BasePlugin
{
    public Plugin()
    {
        var assembly = typeof(Plugin).Assembly;
        SetAttributes(assembly.Location, Path.GetDirectoryName(assembly.Location)!, assembly.GetName().Version!);
    }

    public override string Name => "Home Subtitles";
    public override Guid Id => new("fdf19e50-09d8-4d87-a801-160b1183547c");
}

public sealed class Registrator : IPluginServiceRegistrator
{
    public void RegisterServices(IServiceCollection services, IServerApplicationHost host)
        => services.AddSingleton<ISubtitleProvider, Provider>();
}

public sealed class Provider(IApplicationPaths paths) : ISubtitleProvider
{
    // Never forward the consumer credential to a redirected URL or the file CDN.
    private static readonly HttpClient Client = new(new HttpClientHandler { AllowAutoRedirect = false })
    {
        BaseAddress = new Uri("https://api.opensubtitles.com/api/v1/"),
        Timeout = TimeSpan.FromSeconds(20),
        MaxResponseContentBufferSize = 8 * 1024 * 1024,
        DefaultRequestHeaders = { { "User-Agent", "Homenet v1.0" } }
    };

    public string Name => "Home Subtitles";
    public IEnumerable<VideoContentType> SupportedMediaTypes => [VideoContentType.Movie, VideoContentType.Episode];

    private async Task<JsonNode> Api(string path, CancellationToken ct, object? body = null)
    {
        using var request = new HttpRequestMessage(body == null ? HttpMethod.Get : HttpMethod.Post, path);
        var key = await File.ReadAllTextAsync(Path.Combine(paths.PluginConfigurationsPath, "HomeSubtitles.key"), ct);
        request.Headers.Add("Api-Key", key.Trim());
        request.Headers.Accept.ParseAdd("application/json");
        if (body != null) request.Content = JsonContent.Create(body);
        using var response = await Client.SendAsync(request, ct);
        response.EnsureSuccessStatusCode();
        return (await response.Content.ReadFromJsonAsync<JsonNode>(ct))!;
    }

    public async Task<IEnumerable<RemoteSubtitleInfo>> Search(SubtitleSearchRequest request, CancellationToken ct)
    {
        // The small anonymous allowance belongs to interactive requests. Bazarr handles scheduled work.
        if (request.IsAutomated || string.IsNullOrEmpty(request.TwoLetterISOLanguageName)) return [];
        var episode = request.ContentType == VideoContentType.Episode;
        var args = new SortedDictionary<string, string>(StringComparer.Ordinal)
        {
            ["languages"] = request.TwoLetterISOLanguageName,
            ["type"] = episode ? "episode" : "movie"
        };
        if (request.ProviderIds.TryGetValue("Imdb", out var imdb) && long.TryParse(imdb.TrimStart('t'), out var id))
            args["imdb_id"] = id.ToString();
        else if (request.ProviderIds.TryGetValue("Tmdb", out var tmdb) && long.TryParse(tmdb, out var tmdbId))
            args["tmdb_id"] = tmdbId.ToString();
        else if (episode)
        {
            if (request.ParentIndexNumber == null || request.IndexNumber == null || string.IsNullOrEmpty(request.SeriesName)) return [];
            args["query"] = request.SeriesName;
            args["season_number"] = request.ParentIndexNumber.Value.ToString();
            args["episode_number"] = request.IndexNumber.Value.ToString();
        }
        else
        {
            args["query"] = request.Name;
            if (request.ProductionYear is int year) args["year"] = year.ToString();
        }

        var query = string.Join('&', args.Select(pair => pair.Key + "=" + Uri.EscapeDataString(pair.Value)));
        var response = await Api("subtitles?" + query, ct);
        var results = new List<RemoteSubtitleInfo>();
        foreach (var entry in response["data"]!.AsArray())
        {
            var attr = entry!["attributes"]!;
            if (attr["files"] is not JsonArray { Count: 1 } files || attr["machine_translated"]?.GetValue<bool>() == true) continue;
            var forced = attr["foreign_parts_only"]?.GetValue<bool>() == true;
            var hi = attr["hearing_impaired"]?.GetValue<bool>() == true;
            results.Add(new RemoteSubtitleInfo
            {
                Id = $"{files[0]!["file_id"]}-{request.Language}-{(forced ? 1 : 0)}-{(hi ? 1 : 0)}",
                ProviderName = Name, ThreeLetterISOLanguageName = request.Language, Format = "srt",
                Name = attr["release"]?.ToString() ?? files[0]!["file_name"]!.ToString(),
                Forced = forced, HearingImpaired = hi, DownloadCount = attr["download_count"]?.GetValue<int>(),
                CommunityRating = attr["ratings"]?.GetValue<float>()
            });
        }
        return results;
    }

    public async Task<SubtitleResponse> GetSubtitles(string id, CancellationToken ct)
    {
        if (!Regex.IsMatch(id, @"\A[0-9]{1,10}-[a-z]{2,3}-[01]-[01]\z")) throw new ArgumentException("Invalid subtitle ID");
        var parts = id.Split('-');
        var response = await Api("download", ct, new { file_id = long.Parse(parts[0]), sub_format = "srt" });
        var link = new Uri(response["link"]!.GetValue<string>());
        if (link.Scheme != "https" || !link.IsDefaultPort || !link.Host.EndsWith(".opensubtitles.com", StringComparison.Ordinal))
            throw new InvalidDataException("Unexpected subtitle host");
        var bytes = await Client.GetByteArrayAsync(link, ct);
        if (bytes.AsSpan().IndexOf("-->"u8) < 0) throw new InvalidDataException("No SRT cues returned");
        return new SubtitleResponse
        {
            Stream = new MemoryStream(bytes, writable: false), Format = "srt", Language = parts[1],
            IsForced = parts[2] == "1", IsHearingImpaired = parts[3] == "1"
        };
    }
}
