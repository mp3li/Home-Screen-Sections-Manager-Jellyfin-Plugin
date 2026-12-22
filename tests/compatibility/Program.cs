using System.Reflection;
using System.Security.Claims;
using System.Text.Json;
using System.Xml.Serialization;
using Jellyfin.Database.Implementations.Entities;
using Jellyfin.Plugin.HomeScreenSectionsManager;
using Jellyfin.Plugin.HomeScreenSectionsManager.Api;
using Jellyfin.Plugin.HomeScreenSectionsManager.Configuration;
using Jellyfin.Plugin.HomeScreenSectionsManager.Services;
using MediaBrowser.Common.Configuration;
using MediaBrowser.Controller.Entities;
using MediaBrowser.Controller.Library;
using MediaBrowser.Model.Querying;
using MediaBrowser.Model.Serialization;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;

// This is an isolated contract host using the real Jellyfin 12.4 assemblies.
// It never connects to a server or reads an owner's configuration.
var root = Path.Combine(Path.GetTempPath(), "hssm-compatibility-" + Guid.NewGuid().ToString("N"));
Directory.CreateDirectory(root);
try
{
    var paths = Stub.Create<IApplicationPaths>((method, _) => method.Name.StartsWith("get_", StringComparison.Ordinal)
        ? root : throw new InvalidOperationException(method.Name));
    var serializer = Stub.Create<IXmlSerializer>((method, args) =>
    {
        if (method.Name == "DeserializeFromFile")
        {
            using var stream = File.OpenRead((string)args[1]!);
            return new XmlSerializer((Type)args[0]!).Deserialize(stream);
        }

        if (method.Name == "SerializeToFile")
        {
            using var stream = File.Create((string)args[1]!);
            new XmlSerializer(args[0]!.GetType()).Serialize(stream, args[0]);
            return null;
        }

        throw new InvalidOperationException(method.Name);
    });

    var plugin = new Plugin(paths, serializer);
    Check(plugin.Id == Guid.Parse("7948ef78-238c-4a8b-be2b-3ab473e50a1b"), "existing plugin identity");
    Check(plugin.ConfigurationFileName == "Jellyfin.Plugin.HomeScreenSectionsManager.xml", "existing settings filename");

    // Representative pre-upgrade XML: deliberately omits newer optional fields.
    File.WriteAllText(plugin.ConfigurationFilePath, """
        <PluginConfiguration>
          <AbyssAccentColor>#123456</AbyssAccentColor>
          <EnableMyList>true</EnableMyList>
          <MediaBarIntervalSeconds>17</MediaBarIntervalSeconds>
          <MediaBarImageType>primary</MediaBarImageType>
          <PageOrder><string>home</string><string>favorites</string><string>manager-movies</string></PageOrder>
          <Pages><HomeScreenPageDefinition><Id>manager-movies</Id><Name>Movies</Name></HomeScreenPageDefinition></Pages>
          <SectionOrder><string>jellyfin-0-resume</string><string>manager-picks</string></SectionOrder>
          <Sections><HomeScreenSectionDefinition>
            <Id>manager-picks</Id><Name>Saved Picks</Name><PageId>home</PageId><Type>manual-content</Type>
            <ContentOrder>manual</ContentOrder><ArtSize>small</ArtSize><ArtType>primary</ArtType>
            <ArtShape>poster</ArtShape><IsApplied>true</IsApplied><IsMediaBar>true</IsMediaBar>
            <ItemIds><string>first</string><string>second</string></ItemIds>
          </HomeScreenSectionDefinition></Sections>
        </PluginConfiguration>
        """);
    var config = plugin.Configuration;
    Check(config.Sections.Single().ItemIds.SequenceEqual(["first", "second"]), "existing XML item order loads");
    Check(config.Pages.Single().Name == "Movies" && config.AbyssAccentColor == "#123456", "existing page and theme load");
    // More than one page must survive an appearance-only save and restart.
    config.Sections[0].ItemIds = Enumerable.Range(0, 80).Select(i => "saved-" + i).ToList();
    var beforeIds = config.Sections[0].ItemIds.ToArray();
    var beforeOrder = config.SectionOrder.ToArray();
    var beforePages = config.PageOrder.ToArray();
    plugin.ApplySection("manager-picks", new ApplySectionRequest
    {
        ItemIds = null, ContentOrder = "manual", ArtSize = "large", ArtType = "primary",
        ArtShape = "poster", IsMediaBar = true,
    });
    plugin = new Plugin(paths, serializer);
    config = plugin.Configuration;
    Check(config.Sections.Single().ItemIds.SequenceEqual(beforeIds), "all saved IDs survive appearance save and reload");
    Check(config.SectionOrder.SequenceEqual(beforeOrder) && config.PageOrder.SequenceEqual(beforePages), "hybrid and page order survive");
    Check(config.MediaBarIntervalSeconds == 17 && config.MediaBarImageType == "primary" && config.AbyssAccentColor == "#123456", "unrelated theme and media-bar settings survive");

    var client = new HomeScreenClientController { ControllerContext = new() { HttpContext = new DefaultHttpContext() } };
    var initial = Json(client.GetClientSettings());
    Check(initial.GetProperty("Sections")[0].GetProperty("ItemIds").GetArrayLength() == 16, "startup remains bounded");
    var page = Json(client.GetSectionItemIds("manager-picks", 64, 16));
    Check(page.GetProperty("TotalRecordCount").GetInt32() == 80 && page.GetProperty("ItemIds")[15].GetString() == "saved-79", "saved tail remains pageable");
    var bootstrap = (ContentResult)client.GetBootstrapScript();
    Check(bootstrap.Content!.Contains("version='" + plugin.Version + "'", StringComparison.Ordinal), "bootstrap uses assembly version");
    using (var stream = typeof(Plugin).Assembly.GetManifestResourceStream("Jellyfin.Plugin.HomeScreenSectionsManager.Web.homeScreenClient.js")!)
    using (var reader = new StreamReader(stream))
        Check(reader.ReadToEnd().Contains("CLIENT_VERSION = \"" + plugin.Version + "\"", StringComparison.Ordinal), "embedded client and assembly versions match");

    var user = new User("compatibility", "test", "test");
    var userManager = Stub.Create<IUserManager>((method, args) => method.Name == "GetUserById" && (Guid)args[0]! == user.Id
        ? user : throw new InvalidOperationException(method.Name));
    InternalItemsQuery? observedQuery = null;
    var library = Stub.Create<ILibraryManager>((method, args) =>
    {
        if (method.Name != "GetItemsResult") throw new InvalidOperationException(method.Name);
        observedQuery = (InternalItemsQuery)args[0]!;
        return new QueryResult<BaseItem> { Items = [new MediaBrowser.Controller.Entities.Movies.Movie { Id = Guid.Parse("aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa") }], TotalRecordCount = 23 };
    });
    var list = new MyListItemsController(library, userManager) { ControllerContext = Context(user.Id) };
    var liked = Json(list.Get(16, 16));
    Check(observedQuery?.User == user && observedQuery.IsLiked == true && observedQuery.StartIndex == 16 && observedQuery.Limit == 16, "My List uses signed-in user and requested page on 12.4");
    Check(liked.GetProperty("TotalRecordCount").GetInt32() == 23, "My List retains response format");
    list.ControllerContext = new() { HttpContext = new DefaultHttpContext() };
    Check(list.Get().Result is UnauthorizedResult, "My List rejects missing user");

    // Exercise Jellyfin 12's real Folder.GetLinkedChildren resolution, rather
    // than assuming a successful compile preserves collection membership.
    var movie = new MediaBrowser.Controller.Entities.Movies.Movie { Id = Guid.NewGuid() };
    var collection = new MediaBrowser.Controller.Entities.Movies.BoxSet
    {
        Id = Guid.NewGuid(), Name = "Collection", SortName = "Collection", LinkedChildren = [new LinkedChild { ItemId = movie.Id }],
    };
    var collectionLibrary = Stub.Create<ILibraryManager>((method, args) =>
    {
        if (method.Name != "GetItemList") throw new InvalidOperationException(method.Name);
        var query = (InternalItemsQuery)args[0]!;
        return query.ItemIds.Length > 0 ? new List<BaseItem> { movie } : new List<BaseItem> { collection };
    });
    BaseItem.LibraryManager = collectionLibrary;
    var details = new DetailCollectionsController(collectionLibrary);
    Check(Json(details.GetCollections(movie.Id)).GetProperty("ItemIds")[0].GetString() == collection.Id.ToString("N"), "native 12.4 linked-child resolution retains collection membership");
    Check(Json(details.GetCollections(Guid.NewGuid())).GetProperty("ItemIds").GetArrayLength() == 0, "nonmembers stay excluded");

    var song = Guid.NewGuid();
    var otherUser = Guid.NewGuid();
    new RecentListeningStore().Record(song, [user.Id], DateTimeOffset.UtcNow);
    var listening = new RecentListeningController(new RecentListeningStore()) { ControllerContext = Context(user.Id) };
    Check(Json(listening.Get()).GetProperty("ItemIds")[0].GetString() == song.ToString("N"), "listening history survives reload");
    listening.ControllerContext = Context(otherUser);
    Check(Json(listening.Get()).GetProperty("ItemIds").GetArrayLength() == 0, "listening history stays private to its user");
    Console.WriteLine("Jellyfin 12.4 persistence, paging, identity, assets, My List and listening contracts passed.");
}
finally
{
    Directory.Delete(root, true);
}

static void Check(bool condition, string label)
{
    if (!condition) throw new InvalidOperationException("Failed: " + label);
    Console.WriteLine("PASS " + label);
}

static JsonElement Json(ActionResult<object> result) => JsonSerializer.SerializeToElement(((OkObjectResult)result.Result!).Value);

static ControllerContext Context(Guid userId) => new()
{
    HttpContext = new DefaultHttpContext
    {
        User = new ClaimsPrincipal(new ClaimsIdentity([new Claim("Jellyfin-UserId", userId.ToString())], "test")),
    },
};

public class Stub : DispatchProxy
{
    public Func<MethodInfo, object?[], object?> Handler { get; set; } = null!;

    public static T Create<T>(Func<MethodInfo, object?[], object?> handler) where T : class
    {
        var proxy = Create<T, Stub>();
        ((Stub)(object)proxy).Handler = handler;
        return proxy;
    }

    protected override object? Invoke(MethodInfo? targetMethod, object?[]? args) => Handler(targetMethod!, args ?? []);
}
