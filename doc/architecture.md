# ACAC Architecture

ACAC is a browser-only app that uses the Geni API to find common
ancestors for a group of profiles. The browser fetches data with the
user's Geni login and stores the local cache in the Origin Private
File System. There is no application server.

## Main Data Flow

`index.js` owns page state and DOM construction: profile and group
actions, tree-building controls, import/export, and status messages.
`TreeBuilder` fetches profiles, unions, and parents through an
injected Geni client, stores profiles in the database, and follows
merges. After fetching, `Database.createAncestors()` rebuilds ancestor
sets and generation distances; `ancestor_finder.js` uses those to
group profiles. `display_functions.js` computes display values without
touching the DOM, so those calculations can be tested separately.

## Module Responsibilities

- `async_geni.js`: `GeniClient` serializes API operations through one
  queue, retries Geni rate-limit responses after five seconds, and
  supports stopping and restarting fetches. It keeps the Geni access
  and refresh tokens in the storage it is given (sessionStorage in
  `index.js`) and passes them to `Geni.init`, so a reloaded or
  duplicated tab stays logged in while a new tab logs in for itself.
  When Geni answers an `OAuthException` that the SDK could not cure by
  refreshing the token, the client forgets the login, stops fetching,
  and calls `onLoggedOut`. If Geni does not answer an operation within
  five seconds, the operation is rejected, a late answer is ignored,
  the login is forgotten and fetching stopped, and the client calls
  `onTimeout`; `index.js` shows this as a surprise, and the next
  operation asks for a new login. `logout()`, behind the page's "Log
  out of Geni" button, does the same on the user's request; it does
  not call the SDK's `Geni.Auth.logout`, which would log the user out
  of geni.com itself.
- `tree_builder.js`: `TreeBuilder` fetches profiles to add, builds
  ancestors to a year or generation limit, and refreshes trees through
  a shared pool so shared ancestors are refreshed once. It follows
  `merged_into`, records merges, and reports unexpected API answers
  through hooks. Path results are imported by profile API URL; their
  union data, rather than the path's relation labels, establishes
  parent links.
- `database.js`: `Person` and `Database` hold records and derived
  ancestor data. Profile records are keyed by Geni GUID;
  `getByIdAttribute` maps Geni's `profile-<id>` identifiers to GUIDs.
  `father()` and `mother()` contain GUIDs. `parents` contains API
  URLs, with `undefined` meaning not fetched and `[]` meaning no known
  parents. Merges retain aliases so older references still resolve.
  `ancestorIds` and `ancestorDistances` (ancestor id to shortest
  number of generations up) follow the parent links and are always up
  to date, unlike the sets built by `createAncestors()`.
- `geni_structures.js`: API structure helpers, including
  `resolveParents`, `isolateId`, and `profileFields`. A field used by
  the app must be added to `profileFields`; the fake client filters
  profile data using that list too.
- `display_functions.js`: display values that do not touch the DOM.
  The shared-ancestors matrix below the page's boxes is calculated
  here. `profileSections` splits the profiles into sections, one for
  each person group of more than one in the group order, then one for
  the rest; within a section the profile list's order is kept, and
  `index.js` draws a stronger border where a section starts.
  `kinshipMatrix` gives each pair its kinship, the sum of 2^-(g1+g2)
  over the most recent common ancestors (those that are not ancestors
  of another common ancestor), where g1 and g2 are the generations up
  from the two profiles by the shortest path and a profile counts as
  its own ancestor at 0. A parent and child, or full siblings, have
  1/2 and first cousins 1/8; ancestors unknown to the database only
  lower it. The cell colors are bands of two generations of distance
  (`kinshipBand`), white for none, and the pop-up gives the number of
  the row profile's ancestors that the column profile has or is, out
  of all of them, and names parent, child, sibling, grandparent and
  grandchild when the closest common ancestor is that near. Half
  relations are not told apart from full ones except by the lower
  kinship, so a half-sibling is a band lighter than its label in the
  legend.
- `ancestor_finder.js`: grouping algorithms based on shared ancestors,
  kinship scores, closest ancestors, completeness, or root
  descendants. The selected profile groups and their display contents
  are built in `index.js` using `display_functions.js`.
- `groups.js`: group membership, notes, and profiles excluded from
  matching, held in memory by `GroupStore` and saved in the database
  file by `opfsdb.js`. `mergeGroups` merges the groups of two tabs
  three ways; both notes texts are kept, separated by `\n---\n`, when
  both tabs changed them. `readStoredGroups` reads the groups that
  older versions kept in localStorage. The name of the current group
  is not part of the groups: each tab keeps its own in `index.js`,
  remembered in sessionStorage, and a new tab starts with the one in
  the database file (see `opfsdb.js`).
- `file_export.js`: whole-database and group export/import. When
  merging records, newer Geni `updated_at` data replaces older
  attributes while parent links from either record are retained.
- `opfsdb.js`: `DatabaseFile` persists the profile database and groups
  in one file in the Origin Private File System. The file has a
  version number that is incremented on each save. If the stored
  version is higher than the one the tab last loaded or saved, another
  tab has saved, and the stored data is merged into the tab's
  (`Database.mergeFrom`, `mergeGroups`) before saving. Saves run under
  a Web Lock, and loading reads the file under the same lock: a file
  snapshot read while another tab saves fails with `NotReadableError`.
  If a save cannot read the stored file, the save fails and the file
  is kept; only a file whose contents are not a database is
  overwritten. `index.js` shows a failed load as an unexpected error
  and stops starting the page, rather than going on with an empty
  database. `replace`, used by "Load from file" to restore a backup,
  writes a new file without reading the stored one: it moves the old
  file to `GeniDatabase.old` (or deletes it if it cannot be moved) and
  gives the new file a higher version than the old one, so other tabs
  merge it rather than save over it. A tab whose load failed reloads
  after the restore. A file with no `groups` is migrated from
  localStorage. Each save also stores the saving tab's current group,
  which a new tab starts with; files from older versions have none,
  and the old `currentSet` key in localStorage is read instead.
  localStorage is only read. The page's display settings (initials
  only, grouping algorithm and year limit, "Show") are kept per tab in
  sessionStorage, so saving the file is the only change that reaches
  other tabs. Deleting profiles is not merged: a removed profile comes
  back from another tab's file.
- `fake_opfs.js`: in-memory fakes of the file system directory and Web
  Locks, used by `opfsdb.test.js`.
- `fake_geni_client.js`: an in-memory Geni API fake used by
  `tree_builder.test.js`.
- `tools/count_groups.js`: manually compares grouping algorithms on a
  saved database.
- `tools/make_screenshots.js`: regenerates the ACAC screenshots in
  `doc/` by loading the invented family in `tools/sample-group.json`
  into the page in headless Chrome (see "Updating the Documentation"
  in `AGENTS.md`).

## Tree Building and Path Search

Ordinary tree building follows parent links only while profiles meet
the UI's year limit; known profiles are not fetched again. The
per-profile path action searches from the selected profile to each
other profile in the group. Geni path results include both endpoints
in `relations`, a `step_count`, `relationship`, and a `status`. ACAC
reports counts for `done`, `pending`, `overloaded`, and `not found`;
it does not retry pending responses.

Paths longer than the configured length limit are discarded whole. For
accepted paths, ACAC fetches relation profiles using their API URLs,
stores them by GUID, and fetches unions to resolve parents. Profiles
fetched for this path expansion with a known birth year earlier than
the configured age limit are not added to the database. Missing birth
years do not fail that cutoff. The completion message reports
discarded paths and unique discarded profile IDs. New profile
additions are saved when the Geni request queue transitions from
non-empty to empty, after a short delay for response handlers to
finish.

## Geni API Findings

These findings come from API experiments and should be rechecked if
Geni behavior changes:

- `profile/ancestors` works only for the logged-in user's own profile;
  other profiles return permission denied. Its `generations` parameter
  has failed with both numeric and string values, so tree building
  uses profile and union requests instead.
- `fields=` selects profile fields, and requesting nested `birth`
  returns `birth.date.year`. Profile records include `updated_at` as
  an epoch-seconds string and `profile_url` for browser links.
- A merged profile is expected to return `merged_into` as a profile
  API URL; the client follows that pointer. Unexpected profile answers
  stop fetching for inspection.
- `profile?ids=a,b,c` and `/union` with `{ids: [...]}` support
  batching; the maximum batch size has not been established.
- In `jsdk.js`, cookie storage of the token is switched on with the
  option `cookies`, not `cookie`, and `init` reads the token cookie
  before it switches cookie support on, so the SDK cannot restore a
  login from its cookie. `init` accepts `access_token` and
  `refresh_token` instead. `Geni.connect` calls back with no answer if
  the SDK already has a token. On an `OAuthException` the SDK tries
  once to refresh the token, and only clears its token that first
  time. What Geni answers for an expired token, and how long tokens
  last, has not been observed; a made-up token gives `OAuthException`
  "Invalid access token". Operations that never get an answer are
  believed to happen when the token has expired, which is why
  `GeniClient` treats a missing answer as a lost login; this has not
  been confirmed.
- Rate-limit responses include `X-API-Rate-Limit`,
  `X-API-Rate-Remaining`, and `X-API-Rate-Window`. Parallel requests
  do not improve throughput.
- `profile/path-to` returns ordered relation entries with names and
  profile API URLs; sample responses also include `step_count`. A
  relation's label such as `brother` or `son` is not sufficient to
  infer parent links, so ACAC uses unions.
- Login without `jsdk.js` works the way the SDK does it: a popup to
  `https://www.geni.com/oauth/authorize` with `response_type=token`,
  `client_id`, `display=popup`, a `callback` name, and the page's
  `origin`. The Geni page in the popup sends the opener a
  `postMessage` with a query string holding `callback`,
  `access_token`, and `refresh_token`. `logintest.html` tries this.
- The full-page redirect flow from the public documentation
  (`/platform/oauth/authorize` with `redirect_uri`) showed the
  authorize screen, but after the user allowed access it ended on
  `geni.com/home` with no token. Geni ignored the `redirect_uri` for a
  page served from `127.0.0.1`; whether one on the app's registered
  Site Domain would work has not been tested.
- The API returns plain JSON, but every response, including preflights
  and `/platform/oauth/validate_token`, has
  `Access-Control-Allow-Origin: https://www.geni.com` whatever the
  request's origin. Browsers therefore block `fetch` from other
  origins, both with an `Authorization: Bearer` header (the preflight
  fails) and with an `access_token` query parameter. The header case
  was seen with a real token, the query parameter case with a fake
  one. JSONP with a `callback` parameter works, which is what
  `jsdk.js` uses. Browser extensions such as SmartCopy avoid the limit
  through host permissions, which web pages cannot have.

## Known Issues and Limits

- `index.js` has only a smoke test, `index_page.test.js`, which loads
  the page in headless Chrome and checks that it starts without
  errors. Test UI changes in a browser when possible; API behavior can
  be inspected with `testpage.html`, and login without `jsdk.js` with
  `logintest.html`. Neither page is deployed.
