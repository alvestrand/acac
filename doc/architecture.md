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
  matching, held in memory by `GroupStore` and saved in the groups
  file by `opfsdb.js`. `mergeGroups` merges the groups of two tabs
  three ways; both notes texts are kept, separated by `\n---\n`, when
  both tabs changed them. `readStoredGroups` reads the groups that
  older versions kept in localStorage. The name of the current group
  is not part of the groups: each tab keeps its own in `index.js`,
  remembered in sessionStorage, and a new tab starts with the one in
  the groups file (see `opfsdb.js`).
- `file_export.js`: whole-database and group export/import. "Save to
  file" writes two files, `acac-Cache-<date>.json` (`persons`,
  `merged`) and `acac-Groups-<date>.json` (`groups`, each group an
  object of `members`, `notes` and `excluded`, and `currentGroup`),
  like the two files in the browser. Older versions had each group as
  a list of members, with `excluded` and `groupNotes` as separate maps
  by group name; `importedGroups` reads those too. `parseExport`
  accepts either, or the single file with both that older versions
  wrote; `combineExports` puts several together, and `applyImport`
  replaces only the parts present, so that loading one file leaves the
  other part as it is (`DatabaseFile.replace` is told which parts to
  replace). When merging records, newer Geni `updated_at` data
  replaces older attributes while parent links from either record are
  retained.
- `opfsdb.js`: `DatabaseFile` persists the profile database and the
  groups in two files in the Origin Private File System.
  `GeniDatabase` holds the cache of what was fetched from Geni;
  `GeniGroups` holds what the user entered: the groups and the current
  group of the tab that saved last. The cache can be fetched again,
  the groups cannot, so keeping them apart means that clearing,
  replacing or damaging one does not touch the other. Each file has
  its own version number, incremented on each save of it. If a stored
  version is higher than the one the tab last loaded or saved, another
  tab has saved, and the stored data is merged into the tab's
  (`Database.mergeFrom`, `mergeGroups`) before saving. Saves run under
  one Web Lock for both files, and loading reads them under the same
  lock: a file snapshot read while another tab saves fails with
  `NotReadableError`. A save writes the groups file first, so that if
  writing the database fails, the groups are saved. Every save writes
  both files. If a save cannot read a stored file, the save fails and
  the file is kept; only a database file whose contents are not a
  database is overwritten. A groups file that cannot be parsed stops
  the load and fails saves, rather than being overwritten. `index.js`
  shows a failed load as an unexpected error and stops starting the
  page, rather than going on with an empty database. `replace`, used
  by "Load from file" to restore a backup, writes new files without
  reading the stored ones: it moves the old files to
  `GeniDatabase.old` and `GeniGroups.old` (or deletes them if they
  cannot be moved) and gives the new files higher versions than the
  old ones, so other tabs merge them rather than save over them. A tab
  whose load failed reloads after the restore. Groups are taken, in
  this order, from the groups file; from a database file of an older
  version, which held them in a `groups` key and the current group in
  `currentGroup` (the next save writes the groups file and rewrites
  the database file without them); or from localStorage. localStorage
  is only read, and the old `currentSet` key there is read for the
  current group if nothing else has one. The page's display settings
  (initials only, grouping algorithm and year limit, "Show") are kept
  per tab in sessionStorage, so saving the files is the only change
  that reaches other tabs. Deleting profiles is not merged: a removed
  profile comes back from another tab's file.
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

## Known Issues and Limits

- A tab running a version from before the groups got their own file
  keeps writing groups into `GeniDatabase`, where this version no
  longer reads them, so its group changes are lost. Reload any tab
  that was open when ACAC was updated.
- Every save writes the whole database file, even when only the groups
  changed, and so raises its version, which makes other tabs read and
  merge it. Saving only the groups when the database is unchanged
  would avoid that.
- `index.js` has only a smoke test, `index_page.test.js`, which loads
  the page in headless Chrome and checks that it starts without
  errors. Test UI changes in a browser when possible; API behavior can
  be inspected with `testpage.html`.
