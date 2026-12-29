import { Person, Database } from './database.js';
import { GeniClient } from './async_geni.js';
import { isolateId } from './geni_structures.js';
import { DatabaseFile } from './opfsdb.js';
import {
  exportToJsonStrings,
  parseExport,
  combineExports,
  applyImport,
  exportGroupToJsonString,
  parseGroupExport,
  mergeGroupImport,
} from './file_export.js';
import { groupingAlgorithms } from './ancestor_finder.js';
import * as display from './display_functions.js';
import { TreeBuilder } from './tree_builder.js';

let db = new Database();
// The files the database and the groups are saved in, which may also be
// in use by other tabs.
const databaseFile = new DatabaseFile(localStorage);
let lastDatabaseSize = 0;
let profileAdditionCount = 0;
let savedProfileAdditionCount = 0;
// True if the database file could not be read, in which case the page
// stops starting, and "Load from file" can restore a backup.
let databaseUnreadable = false;
const cacheSizeElement = document.getElementById('cache-size');
db.sizeView = (number) => {
  cacheSizeElement.innerText = number;
  if (number > lastDatabaseSize) {
    profileAdditionCount += number - lastDatabaseSize;
  }
  lastDatabaseSize = number;
};

// Save the database and all groups, including the unsaved state of the
// current group. If another tab saved in the meantime, its changes are
// merged in first, and the page is updated to show them.
async function saveDatabaseSnapshot() {
  const additionsAtStart = profileAdditionCount;
  saveCurrentGroupState();
  const result = await databaseFile.save(db, currentGroup);
  // Profiles added by the merge are in the file, so they need no save.
  savedProfileAdditionCount = additionsAtStart + result.added;
  if (result.merged) {
    refreshAfterMerge(result.conflicts);
  }
}

// Show the groups and profiles as they are after a merge of another
// tab's changes into this one.
function refreshAfterMerge(conflictNames) {
  console.log('Merged changes saved by another tab');
  groupNotesElement.value = groupStore.notes(currentGroup);
  if (newGroupBox.hidden) {
    displayGroupSelect();
  }
  loadProfileList();
  buildAncestorGroups();
  if (conflictNames.length > 0) {
    showErrorMessage(
      'Notes were changed in two tabs for group ' +
        conflictNames.map((name) => '"' + name + '"').join(', ') +
        '; both texts were kept.',
    );
  }
}

const errorMessageElement = document.getElementById('error-message');
const loginToGeniButton = document.getElementById('login-to-geni');
const logoutFromGeniButton = document.getElementById('logout-from-geni');

// True if the error message shown tells of a lasting state (install
// error, login status) rather than the outcome of an operation.
let errorMessageLasting = false;

function showErrorMessage(message, lasting = false) {
  errorMessageElement.innerText = message;
  errorMessageElement.hidden = false;
  loginToGeniButton.hidden =
    message !== 'Not logged in' && message !== 'Login failed';
  errorMessageLasting = lasting;
}

function hideErrorMessage() {
  errorMessageElement.hidden = true;
  loginToGeniButton.hidden = true;
}

// Show an error the code did not expect, such as a failure to read or
// write the database file, instead of leaving it to the console.
function showUnexpectedError(kind, error, lasting = false) {
  console.log('Unexpected error:', kind, error);
  showErrorMessage(
    'Unexpected error: ' +
      kind +
      ' (' +
      (error?.message ?? String(error)) +
      '). See the console for more.',
    lasting,
  );
}

// Errors that nothing else catches, from event handlers and promises,
// are shown the same way.
window.addEventListener('error', (event) => {
  showUnexpectedError(
    event.error?.name ?? 'error',
    event.error ?? event.message,
  );
});
window.addEventListener('unhandledrejection', (event) => {
  showUnexpectedError(event.reason?.name ?? 'error', event.reason);
});

// Called when the user asks for a new operation: the error message
// from an earlier one no longer applies.
function startUserOperation() {
  if (!errorMessageLasting) {
    hideErrorMessage();
  }
}

// Pick up the Geni application id
let geniAppId;
try {
  const response = await fetch('.geni_app_id');
  if (response.ok) {
    geniAppId = await response.text();
    geniAppId = geniAppId.replace(/^\s+/gm, '');
    console.log('Geni API is ', geniAppId);
    if (geniAppId.trim() === '') {
      console.log('Geni API key file is empty');
      showErrorMessage('Install error: Geni API key missing', true);
    }
  } else {
    console.log('Fetching Geni API key failed');
    showErrorMessage('Install error: Geni API key missing', true);
  }
} catch (err) {
  console.log('Fetching Geni API threw, error ', err);
  showErrorMessage('Install error: Geni API key missing', true);
}
// The Geni login is kept in sessionStorage, so that it survives
// reloading the tab, but each new tab logs in for itself.
const client = new GeniClient(geniAppId, sessionStorage);
// Don't hide an install error behind the login status.
if (errorMessageElement.hidden && !client.connected) {
  showErrorMessage('Not logged in', true);
}
// The logout button is shown while the client holds a login.
function showLoginState() {
  logoutFromGeniButton.hidden = !client.connected;
}
showLoginState();
client.onLoggedOut = () => {
  showErrorMessage('Not logged in', true);
  showLoginState();
};
// Geni did not answer in time, which seems to happen when the access
// token has expired. The client has forgotten the login, so the next
// operation asks for a new one.
client.onTimeout = (operation) => {
  showLoginState();
  showSurprise(
    'no answer',
    operation +
      ' got no answer within 5 seconds; the next operation will ask you ' +
      'to log in again',
  );
};
client.onCallbackError = (error, operation) => {
  reportSurprise(
    'Geni callback error',
    operation + ': ' + (error?.message ?? String(error)),
    error,
  );
};
let currentQueueSize = 0;
client.queueSizeView = (number, waiting) => {
  const wasBusy = currentQueueSize > 0;
  currentQueueSize = number;
  scheduleRunningCounts();
  if (number === 0) {
    queueSizeElement.innerText = 'Queue empty';
  } else {
    queueSizeElement.innerText =
      'Queue size: ' + number + (waiting ? ' waiting' : '');
  }
  stopFetchingButton.hidden = number === 0;
  if (wasBusy && number === 0) {
    // Let the request's promise handlers store any returned profiles first.
    setTimeout(() => {
      if (
        currentQueueSize === 0 &&
        profileAdditionCount > savedProfileAdditionCount
      ) {
        saveDatabaseSnapshot().catch((error) => {
          console.log('Automatic database save failed', error);
          showErrorMessage(
            'Automatic database save failed: ' +
              (error?.message ?? String(error)),
          );
        });
      }
    }, 0);
  }
};

// Connect to Geni, keeping the error message in sync with login status.
async function connectToGeni() {
  try {
    await client.connect();
    hideErrorMessage();
  } catch (error) {
    showErrorMessage('Login failed', true);
    throw error;
  } finally {
    showLoginState();
  }
}

let profileList = [];
let ancestorGroups = [];
// Ids of the profiles in the current group excluded from matching by
// the user. They are left out when the groups are computed.
let excludedProfileIds = new Set();
// Ids of the profiles that were alone in their group when the groups
// were last computed. They are marked in the profile list. Profiles
// added since then are not, as they have not been grouped yet.
let ungroupedProfileIds = new Set();

// Get UI elements from HTML file.
const groupSelectElement = document.getElementById('group-select');
const groupNotesElement = document.getElementById('group-notes');
const newGroupBox = document.getElementById('new-group-box');
const newGroupNameElement = document.getElementById('new-group-name');
const newGroupButton = document.getElementById('new-group');
const newGroupCreateButton = document.getElementById('new-group-create');
const newGroupCancelButton = document.getElementById('new-group-cancel');
const saveGroupButton = document.getElementById('save-group');
const loadGroupButton = document.getElementById('load-group');
const loadGroupInput = document.getElementById('load-group-input');
const renameGroupButton = document.getElementById('rename-group');
const renameGroupBox = document.getElementById('rename-group-box');
const renameGroupNameElement = document.getElementById('rename-group-name');
const renameGroupOkButton = document.getElementById('rename-group-ok');
const renameGroupCancelButton = document.getElementById('rename-group-cancel');
const deleteGroupButton = document.getElementById('delete-group');
const groupFileMessage = document.getElementById('group-file-message');
const addProfileElement = document.getElementById('add-profile');
const addProfileButton = document.getElementById('add-profile-now');
const addProfileMessage = document.getElementById('add-profile-message');
const addProfileSuggestionsElement = document.getElementById(
  'add-profile-suggestions',
);
const profileListElement = document.getElementById('profile-list');
const sharedMatrixElement = document.getElementById('shared-matrix');
const queueSizeElement = document.getElementById('queue-size');
const saveDatabaseButton = document.getElementById('save-database');
const exportFileButton = document.getElementById('export-file');
const importFileButton = document.getElementById('import-file');
const importFileInput = document.getElementById('import-file-input');
const buildTreeButton = document.getElementById('build-tree');
const stopFetchingButton = document.getElementById('stop-fetching');
const yearLimitElement = document.getElementById('year-limit');
const pathAgeLimitElement = document.getElementById('path-age-limit');
const pathLengthLimitElement = document.getElementById('path-length-limit');
const groupingYearLimitElement = document.getElementById('grouping-year-limit');
const groupingYearLimitValueElement = document.getElementById(
  'grouping-year-limit-value',
);
const recalculateGroupsButton = document.getElementById('recalculate-groups');
const updatePartialProfilesButton = document.getElementById(
  'update-partial-profiles',
);
const groupListElement = document.getElementById('group-list');
const algorithmSelectElement = document.getElementById('algorithm-select');
const displayPathElement = document.getElementById('display-path');
const initialsOnlyElement = document.getElementById('initials-only');

// Groups of profiles, saved in their own file, apart from the database.
const groupStore = databaseFile.groupStore;
// Name of the group currently being worked on. Each tab has its own,
// remembered in sessionStorage for when the tab is reloaded. A new tab
// starts with the current group saved in the groups file.
let currentGroup = '';
const currentGroupKey = 'currentSet';

// Fill the group dropdown with all stored groups, plus the current
// group even if it hasn't been saved, and select the current group.
function displayGroupSelect() {
  groupSelectElement.innerHTML = '';
  groupStore.names(currentGroup).forEach((name) => {
    const option = document.createElement('option');
    option.value = name;
    option.textContent = name === '' ? '(unnamed)' : name;
    groupSelectElement.append(option);
  });
  groupSelectElement.value = currentGroup;
}

function selectGroup(name) {
  currentGroup = name;
  sessionStorage.setItem(currentGroupKey, name);
  closeGroupBoxes();
  displayGroupSelect();
  groupNotesElement.value = groupStore.notes(name);
  loadProfileList();
}

function closeGroupBoxes() {
  newGroupBox.hidden = true;
  renameGroupBox.hidden = true;
}

// Cancel group creation without reloading the current group, so unsaved
// profiles are kept.
function cancelNewGroup() {
  closeGroupBoxes();
  groupSelectElement.value = currentGroup;
}

function currentProfileIds() {
  return profileList.map((p) => p.id());
}

// The ids of the current group's members excluded from matching.
function currentExcludedIds() {
  return currentProfileIds().filter((id) => excludedProfileIds.has(id));
}

// Put the current group as shown on the page into the group store.
function saveCurrentGroupState() {
  groupStore.save(currentGroup, currentProfileIds());
  groupStore.saveNotes(currentGroup, groupNotesElement.value);
  groupStore.saveExcluded(currentGroup, currentExcludedIds());
}

// Switch to another group and recalculate its ancestor groups, then
// save the database, so that the file has both the state of the group
// left and the new current group.
async function switchToGroup(name) {
  saveCurrentGroupState();
  selectGroup(name);
  buildAncestorGroups();
  await saveDatabaseSnapshot();
}

async function createNewGroup() {
  const name = groupStore.create(newGroupNameElement.value);
  if (name === null) {
    return;
  }
  await switchToGroup(name);
}

// Rename the current group to the name in the rename box. The group as
// shown on the page is stored first, so an unsaved group can be renamed.
async function renameCurrentGroup() {
  const newName = renameGroupNameElement.value.trim();
  if (newName === currentGroup) {
    closeGroupBoxes();
    return;
  }
  saveCurrentGroupState();
  if (groupStore.rename(currentGroup, newName) === null) {
    // Keep the box open with the text, so the name can be corrected.
    showErrorMessage(
      newName === ''
        ? 'Enter a name for the group.'
        : 'There is already a group called "' + newName + '".',
    );
    return;
  }
  selectGroup(newName);
  await saveDatabaseSnapshot();
}

// Delete the current group, after asking, and switch to the first
// remaining group (or the unnamed group if there are none).
async function deleteCurrentGroup() {
  const label = currentGroup === '' ? '(unnamed)' : currentGroup;
  if (!confirm('Delete the group "' + label + '"? This cannot be undone.')) {
    return;
  }
  groupStore.remove(currentGroup);
  // Select the next group before saving, as saving stores the page's
  // group under the current name.
  selectGroup(Object.keys(groupStore.groups()).sort()[0] ?? '');
  buildAncestorGroups();
  await saveDatabaseSnapshot();
}

function loadProfileList() {
  profileList = groupStore
    .entries(currentGroup)
    .map((id) => {
      const profile = db.get(id);
      if (!profile) {
        console.log('Group member', id, 'not found in database');
      }
      return profile;
    })
    .filter((profile) => profile);
  excludedProfileIds = new Set(
    groupStore.excluded(currentGroup).map((id) => db.currentId(id)),
  );
  displayProfileList();
}

// Settings are remembered in sessionStorage, so that each tab has its
// own and a new tab starts with the defaults. Only saving the database
// file affects other tabs.

// The "Show initials only" setting is remembered under this key.
const initialsOnlyKey = 'initialsOnly';

// The year limit for grouping ancestors is remembered under this key.
const groupingYearLimitKey = 'groupingYearLimit';

// The "Show" choice (no path, path or tree) is remembered under this
// key.
const displayPathKey = 'displayPath';

// The name of person as shown on the page (see display.displayName).
function displayName(person) {
  return display.displayName(
    person,
    initialsOnlyElement.checked,
    new Set(currentProfileIds()),
  );
}

// Returns a link that opens the person's Geni profile in a new tab.
function profileLink(person) {
  const link = document.createElement('a');
  link.href =
    person.attribute('profile_url') ||
    'https://www.geni.com/people/profile/' + person.guid();
  link.target = '_blank';
  link.rel = 'noopener';
  link.textContent = displayName(person);
  return link;
}

// A short path label. The full name is available on hover, while member
// names still respect the initials-only setting used for screenshots
// (public profiles excepted).
function pathNameLink(person, memberIds) {
  const link = document.createElement('a');
  link.href =
    person.attribute('profile_url') ||
    'https://www.geni.com/people/profile/' + person.guid();
  link.target = '_blank';
  link.rel = 'noopener';
  const firstName = (person.name() ?? '')
    .replace(/\s*\([^)]*\)/g, '')
    .trim()
    .split(/\s+/)[0];
  const hidden = display.hidesName(
    person,
    initialsOnlyElement.checked,
    memberIds,
  );
  link.textContent = hidden
    ? display.displayName(person, true, memberIds)
    : firstName || person.id();
  link.title = hidden ? '' : (person.name() ?? '');
  return link;
}

function fullNameProfileLink(person) {
  // profileLink already shows initials for hidden members.
  const link = profileLink(person);
  if (
    !display.hidesName(
      person,
      initialsOnlyElement.checked,
      new Set(currentProfileIds()),
    )
  ) {
    link.textContent = person.name() ?? '';
  }
  return link;
}

// Returns a menu of actions on a profile in the current group.
function profileMenu(profile) {
  const select = document.createElement('select');
  const title = document.createElement('option');
  title.value = '';
  title.textContent = 'Actions\u2026';
  const remove = document.createElement('option');
  remove.value = 'remove';
  remove.textContent = 'Remove from group';
  const rebuild = document.createElement('option');
  rebuild.value = 'rebuild';
  rebuild.textContent = 'Rebuild tree';
  const extend = document.createElement('option');
  extend.value = 'extend';
  extend.textContent = 'Extend tree';
  const findPaths = document.createElement('option');
  findPaths.value = 'find-paths';
  findPaths.textContent = 'Find paths to other profiles';
  const exclude = document.createElement('option');
  exclude.value = 'exclude';
  exclude.textContent = excludedProfileIds.has(profile.id())
    ? 'Include in matching'
    : 'Exclude from matching';
  select.append(title, remove, extend, rebuild, findPaths, exclude);
  select.addEventListener('change', () => {
    if (select.value !== '') {
      startUserOperation();
    }
    if (select.value === 'remove') {
      removeFromProfileList(profile);
    } else if (select.value === 'extend') {
      extendTree(profile);
    } else if (select.value === 'rebuild') {
      rebuildTree(profile);
    } else if (select.value === 'find-paths') {
      findPathsToGroup(profile);
    } else if (select.value === 'exclude') {
      toggleExcluded(profile);
    }
    select.value = '';
  });
  return select;
}

// While profiles are being fetched, the ancestor counts in the profile
// list are updated at most once per second, so that progress is visible.
// They are worked out from the parent links, since the ancestor sets
// used for the groups are only rebuilt when fetching is finished.
const runningCountsInterval = 1000;
let runningCountsTimer;

function scheduleRunningCounts() {
  if (runningCountsTimer === undefined) {
    runningCountsTimer = setTimeout(() => {
      runningCountsTimer = undefined;
      displayRunningCounts();
    }, runningCountsInterval);
  }
}

// The cell showing the ancestor count of each profile in the list.
// Map of Person -> td element.
let ancestorCountCells = new Map();
// The cell showing the completeness index of each profile in the list.
// Map of Person -> td element.
let completenessCells = new Map();

// The ancestor ids last shown for each profile in the list, by guid.
// Fetching should only add ancestors, so a shown count going down is
// reported as a surprise, to find out why it happens. Merges and
// parents removed on Geni can lower it too, but rarely.
const shownAncestors = new Map();

// Show the ancestor count of profile in cell. source says which code
// worked out the ancestors, for the report.
function showAncestorCount(profile, cell, ancestors, source) {
  cell.textContent = ancestors.size;
  const previous = shownAncestors.get(profile.id());
  shownAncestors.set(profile.id(), ancestors);
  const drop = display.ancestorCountDrop(previous, ancestors, profile.id(), db);
  if (!drop) {
    return;
  }
  const describe = (id) => `${db.get(id)?.name()} (${id})`;
  reportSurprise(
    'ancestor count went down',
    `${displayName(profile)} (${profile.id()}): ` +
      `${previous.size} to ` +
      `${ancestors.size}, in ${source}`,
    {
      lost: drop.lost.map(describe),
      suspects: drop.suspects.map(describe),
      treeBuildsRunning,
    },
  );
}

// Update the ancestor counts and completeness indexes in the profile
// list without redrawing it.
function displayRunningCounts() {
  ancestorCountCells.forEach((cell, profile) => {
    showAncestorCount(
      profile,
      cell,
      db.ancestorIds(profile.id()),
      'running counts',
    );
  });
  const memo = new Map();
  completenessCells.forEach((cell, profile) => {
    cell.textContent = display.formatCompleteness(
      db.completenessIndex(profile.id(), memo),
    );
  });
}

// The column the profile list is sorted on (see display.sortProfiles),
// or undefined for the order added. Only the display is sorted;
// profileList keeps its order.
let profileSortColumn;
let profileSortReversed = false;

function sortProfileList(column) {
  ({ column: profileSortColumn, reversed: profileSortReversed } =
    display.nextSortState(column, profileSortColumn, profileSortReversed));
  displayProfileList();
}

// A column heading that sorts the list on column when clicked.
function sortHeading(text, column) {
  const th = document.createElement('th');
  const link = document.createElement('a');
  link.href = '#';
  link.textContent =
    text +
    display.sortIndicator(column, profileSortColumn, profileSortReversed);
  link.title = 'Sort on this column; click again to reverse';
  link.addEventListener('click', (event) => {
    event.preventDefault();
    sortProfileList(column);
  });
  th.append(link);
  return th;
}

function displayProfileList() {
  profileListElement.innerHTML = '';
  ancestorCountCells = new Map();
  completenessCells = new Map();
  const table = document.createElement('table');
  const th = document.createElement('tr');
  const ancestorsHeading = document.createElement('th');
  ancestorsHeading.textContent = 'Ancestors';
  th.append(
    sortHeading('Name', 'name'),
    ancestorsHeading,
    sortHeading('Generations', 'generations'),
    document.createElement('th'),
  );
  table.append(th);

  // The generations are worked out from the parent links, like the
  // running counts, so that they match the sort order.
  const memo = new Map();
  display
    .sortProfiles(profileList, profileSortColumn, profileSortReversed, db)
    .forEach((profile) => {
      const row = document.createElement('tr');
      const rowClass = display.profileRowClass(
        profile.id(),
        excludedProfileIds,
        ungroupedProfileIds,
      );
      if (rowClass) {
        row.classList.add(rowClass);
      }
      const n = document.createElement('td');
      n.append(profileLink(profile));
      row.append(n);
      const a = document.createElement('td');
      // From the parent links, like the running counts: the ancestor sets
      // are only built when fetching is finished, so during a fetch they
      // would show older, lower counts.
      showAncestorCount(
        profile,
        a,
        db.ancestorIds(profile.id()),
        'profile list',
      );
      ancestorCountCells.set(profile, a);
      row.append(a);
      const c = document.createElement('td');
      c.textContent = display.formatCompleteness(
        db.completenessIndex(profile.id(), memo),
      );
      c.title = 'Complete generations: -log2(1 - completeness index)';
      completenessCells.set(profile, c);
      row.append(c);
      const m = document.createElement('td');
      m.append(profileMenu(profile));
      row.append(m);
      table.append(row);
    });
  profileListElement.append(table);
  // The matrix is an extra; a failure in it must not stop the rest of
  // the page, such as the groups shown after the profile list.
  try {
    displaySharedMatrix();
  } catch (error) {
    sharedMatrixElement.innerHTML = '';
    showUnexpectedError('shared ancestors matrix', error);
  }
}

// Show a square matrix of the profiles in the list, with the members of
// each person group together and otherwise in the order of the list, where each cell is colored by the number of ancestors the row's
// and the column's profiles share.
function displaySharedMatrix() {
  sharedMatrixElement.innerHTML = '';
  const sections = display.profileSections(
    display.sortProfiles(
      profileList,
      profileSortColumn,
      profileSortReversed,
      db,
    ),
    ancestorGroups,
  );
  const profiles = sections.flat();
  // The indexes where a new section starts get a stronger border.
  const sectionStarts = new Set();
  sections.reduce((start, section) => {
    sectionStarts.add(start);
    return start + section.length;
  }, 0);
  sectionStarts.delete(0);
  if (profiles.length < 2) {
    return;
  }
  const ancestorIdsMemo = new Map();
  const memoizedAncestorIds = (id) => {
    if (!ancestorIdsMemo.has(id)) {
      ancestorIdsMemo.set(id, db.ancestorIds(id));
    }
    return ancestorIdsMemo.get(id);
  };
  const rows = display.kinshipMatrix(
    profiles,
    (id) => db.ancestorDistances(id),
    memoizedAncestorIds,
  );
  const table = document.createElement('table');
  table.className = 'shared-matrix';
  // The first row has the initials of the profiles, written vertically.
  const heading = document.createElement('tr');
  heading.append(document.createElement('td'));
  profiles.forEach((profile, j) => {
    const th = document.createElement('th');
    th.className = 'column-heading';
    th.classList.toggle('section-start-column', sectionStarts.has(j));
    th.textContent = display.initials(profile.name());
    heading.append(th);
  });
  table.append(heading);
  rows.forEach((cells, i) => {
    const row = document.createElement('tr');
    const name = document.createElement('th');
    name.className = 'row-heading';
    name.classList.toggle('section-start-row', sectionStarts.has(i));
    name.textContent = displayName(profiles[i]);
    row.append(name);
    cells.forEach((matrixCell, j) => {
      const cell = document.createElement('td');
      cell.classList.toggle('section-start-row', sectionStarts.has(i));
      cell.classList.toggle('section-start-column', sectionStarts.has(j));
      if (i === j) {
        cell.classList.add('self');
      } else {
        cell.style.background = display.kinshipCellColor(matrixCell.kinship);
        cell.title = display.kinshipCellTitle(matrixCell);
      }
      row.append(cell);
    });
    table.append(row);
  });
  sharedMatrixElement.append(table, kinshipLegend());
}

// A line of colored squares explaining the colors of the matrix.
function kinshipLegend() {
  const legend = document.createElement('div');
  legend.className = 'shared-legend';
  const entries = [['rgb(255, 255, 255)', 'no common ancestor']];
  display.kinshipColors.forEach((color, index) => {
    entries.push([`rgb(${color.join(', ')})`, display.kinshipLabels[index]]);
  });
  entries.forEach(([color, label]) => {
    const swatch = document.createElement('span');
    swatch.className = 'swatch';
    swatch.style.background = color;
    legend.append(swatch, ` ${label} `);
  });
  return legend;
}

function addNameToProfileList(person) {
  if (profileList.find((entry) => entry.guid() == person.guid())) {
    console.log('Profile already in list');
    return false;
  } else {
    profileList.push(person);
    displayProfileList();
    return true;
  }
}

// Exclude a profile from matching, or include it again, and recompute
// the groups. Like adding, this takes effect in storage when the group
// is saved.
function toggleExcluded(profile) {
  if (!excludedProfileIds.delete(profile.id())) {
    excludedProfileIds.add(profile.id());
  }
  buildAncestorGroups();
}

// Remove a profile from the current group. The person stays in the
// database. Like adding, this takes effect in storage when the group
// is saved.
function removeFromProfileList(profile) {
  profileList = profileList.filter((entry) => entry !== profile);
  excludedProfileIds.delete(profile.id());
  buildAncestorGroups();
}

let profileBeingFetched;

function treeBuildingResult(person) {
  return display.treeBuildingResult(displayName(person), client.stopped);
}

async function addProfile() {
  if (addProfileElement.value.trim() === '') {
    return;
  }
  // Pressing the Add button can trigger both a change and a click event,
  // so ignore a second add of the profile being added.
  const guid = isolateId(addProfileElement.value.trim());
  if (guid === profileBeingFetched) {
    console.log('addProfile called twice on', guid, ', ignoring');
    return;
  }
  profileBeingFetched = guid;
  startTreeBuild();
  try {
    if (!client.connected) {
      await connectToGeni();
    }
    addProfileMessage.innerText = 'Fetching id ' + guid;
    const person = await treeBuilder.fetchProfileToAdd(guid);
    if (!person) {
      addProfileMessage.innerText = 'Add did not find a profile';
      return;
    }
    if (!addNameToProfileList(person)) {
      addProfileMessage.innerText =
        displayName(person) + ' is already in the group';
      return;
    }
    addProfileElement.value = '';
    console.log('Building tree for added person', person.name());
    addProfileMessage.innerText = 'Building tree for ' + displayName(person);
    await treeBuilder.buildTreeForPerson(
      person,
      2025,
      Number(yearLimitElement.value),
    );
    buildAncestorGroups();
    addProfileMessage.innerText = treeBuildingResult(person);
  } catch (error) {
    console.log('Add failed, message ', error);
    addProfileMessage.innerText =
      'Add failed, error ' + (error?.message ?? JSON.stringify(error));
    return;
  } finally {
    profileBeingFetched = undefined;
    finishTreeBuild();
  }
}

// An answer from Geni did not match what the code expects (see
// TreeBuilder): show it on the page. Fetching is stopped.
function showSurprise(kind, details) {
  showErrorMessage(
    'Unexpected Geni answer: ' +
      kind +
      ' (' +
      details +
      '). Fetching stopped; see the console for more.',
  );
}

// Show an unexpected finding of the page's own, and stop fetching.
function reportSurprise(kind, details, answer) {
  console.log('Unexpected Geni answer:', kind, details, answer);
  showSurprise(kind, details);
  client.stop();
}

// Replace persons in the profile list that have been merged into others.
function followMergesInProfileList() {
  const seen = new Set();
  profileList = profileList
    .map((entry) => db.get(entry.id()) ?? entry)
    .filter((entry) => !seen.has(entry) && seen.add(entry));
  excludedProfileIds = new Set(
    excludedProfileIds.values().map((id) => db.currentId(id)),
  );
}

const treeBuilder = new TreeBuilder(client, db, {
  onSurprise: showSurprise,
  onMerge: followMergesInProfileList,
  onMessage: (text) => {
    addProfileMessage.innerText = text;
  },
  name: displayName,
});

// Number of tree builds running, from the Build tree or the Add button.
// The Build tree button is disabled while any is running.
let treeBuildsRunning = 0;

function startTreeBuild() {
  treeBuildsRunning++;
  buildTreeButton.disabled = true;
  updatePartialProfilesButton.disabled = true;
  client.start();
}

function finishTreeBuild() {
  treeBuildsRunning--;
  if (treeBuildsRunning === 0) {
    buildTreeButton.disabled = false;
    updatePartialProfilesButton.disabled = false;
  }
}

async function buildTree(yearLimit) {
  await connectToGeni();
  for (const person of profileList) {
    if (client.stopped) {
      console.log('Tree build stopped');
      break;
    }
    console.log('Starting tree for root person', person.name());
    await treeBuilder.buildTreeForPerson(person, 2025, yearLimit);
  }
  console.log('Tree build finished, computing ancestor groups');
  buildAncestorGroups();
}

// Ancestors with fewer known ancestors than this get a link in the
// group list for fetching more of them.
const fewAncestors = 4;
const extraGenerations = 2;

// Fetch ancestors of person that are not in the database yet, back to
// yearLimit and at most generations generations, and recalculate the
// groups. Profiles already fetched are not fetched again.
async function fetchAncestors(person, yearLimit, generations = Infinity) {
  startTreeBuild();
  try {
    if (!client.connected) {
      await connectToGeni();
    }
    addProfileMessage.innerText =
      'Fetching ancestors of ' + displayName(person);
    await treeBuilder.buildTreeForPerson(person, 2025, yearLimit, generations);
    buildAncestorGroups();
    addProfileMessage.innerText = treeBuildingResult(person);
  } catch (error) {
    console.log('Fetching ancestors failed, message ', error);
    addProfileMessage.innerText =
      'Fetching ancestors failed, error ' +
      (error?.message ?? JSON.stringify(error));
  } finally {
    finishTreeBuild();
  }
}

// Fetch extraGenerations of ancestors for person, regardless of the
// "back to" year limit.
function fetchMoreAncestors(person) {
  return fetchAncestors(person, -Infinity, extraGenerations);
}

// Fetch new ancestors of person back to the "back to" year limit, the
// way the Build tree button does for the whole group.
function extendTree(person) {
  return fetchAncestors(person, Number(yearLimitElement.value));
}

// Fetch person and all ancestors back to the "back to" year limit again,
// to pick up changes and new parents on Geni, and recalculate the groups.
// If other rebuilds are running, this waits until they are all done.
async function rebuildTree(person) {
  startTreeBuild();
  try {
    if (!client.connected) {
      await connectToGeni();
    }
    addProfileMessage.innerText = 'Rebuilding tree for ' + displayName(person);
    await treeBuilder.rebuild(person, Number(yearLimitElement.value));
    buildAncestorGroups();
    addProfileMessage.innerText =
      (client.stopped ? 'Stopped' : 'Finished') +
      ' rebuilding tree for ' +
      displayName(person);
  } catch (error) {
    console.log('Rebuilding tree failed, message ', error);
    addProfileMessage.innerText =
      'Rebuilding tree failed, error ' +
      (error?.message ?? JSON.stringify(error));
  } finally {
    finishTreeBuild();
  }
}

// Fetch again every profile in the database that has no "public" field,
// such as those fetched before the field was asked for.
async function updatePartialProfiles() {
  const partial = db.personsLackingAttribute('public');
  if (partial.length === 0) {
    addProfileMessage.innerText = 'Database already OK';
    return;
  }
  startTreeBuild();
  try {
    if (!client.connected) {
      await connectToGeni();
    }
    addProfileMessage.innerText = `Refetching ${partial.length} profiles`;
    const refreshed = await treeBuilder.refetchProfiles(partial);
    buildAncestorGroups();
    addProfileMessage.innerText = `Refreshed ${refreshed} profiles`;
  } catch (error) {
    console.log('Updating partial profiles failed, message ', error);
    addProfileMessage.innerText =
      'Updating partial profiles failed, error ' +
      (error?.message ?? JSON.stringify(error));
  } finally {
    finishTreeBuild();
  }
}

// Find the blood path from person to every other group member, adding
// profiles from each completed path to the cached tree within the limits.
async function findPathsToGroup(person) {
  startTreeBuild();
  try {
    if (!client.connected) {
      await connectToGeni();
    }
    const pathLengthLimit = Number(pathLengthLimitElement.value);
    const pathAgeLimit = Number(pathAgeLimitElement.value);
    const others = profileList.filter((other) => other.id() !== person.id());
    const pathResult = await treeBuilder.findPathsToProfiles(
      person,
      others,
      pathLengthLimit,
      pathAgeLimit,
      (other) => {
        addProfileMessage.innerText =
          'Finding path from ' +
          displayName(person) +
          ' to ' +
          displayName(other);
      },
    );
    followMergesInProfileList();
    buildAncestorGroups();
    addProfileMessage.innerText =
      (client.stopped ? 'Stopped' : 'Finished') +
      ' finding paths from ' +
      displayName(db.get(person.id()) ?? person) +
      '. Path statuses: done ' +
      pathResult.statusCounts.done +
      ', pending ' +
      pathResult.statusCounts.pending +
      ', overloaded ' +
      pathResult.statusCounts.overloaded +
      ', not found ' +
      pathResult.statusCounts['not found'] +
      ', other ' +
      pathResult.statusCounts.other +
      '; added ' +
      pathResult.added +
      ' new profiles' +
      '; discarded ' +
      pathResult.pathsDiscarded +
      ' paths over ' +
      pathLengthLimit +
      ' steps and ' +
      pathResult.profilesDiscarded.length +
      ' profiles born before ' +
      pathAgeLimit;
  } catch (error) {
    console.log('Finding paths failed, message ', error);
    addProfileMessage.innerText =
      'Finding paths failed, error ' +
      (error?.message ?? JSON.stringify(error));
  } finally {
    finishTreeBuild();
  }
}

// The ancestor count of person in [], as a link that fetches more
// ancestors if there are few.
function ancestorCount(person) {
  const count = person.ancestors().size;
  if (count >= fewAncestors) {
    return document.createTextNode(`[${count}]`);
  }
  const span = document.createElement('span');
  const link = document.createElement('a');
  link.href = '#';
  link.title = `Fetch ${extraGenerations} generations of ancestors`;
  link.textContent = count;
  link.addEventListener('click', (event) => {
    event.preventDefault();
    startUserOperation();
    fetchMoreAncestors(person);
  });
  span.append('[', link, ']');
  return span;
}

// Grouping algorithm menu ==========================================

// The chosen algorithm is remembered in sessionStorage under this key.
const algorithmKey = 'groupingAlgorithm';

function displayAlgorithmSelect() {
  for (const name of Object.keys(groupingAlgorithms)) {
    const option = document.createElement('option');
    option.value = name;
    option.textContent = display.algorithmLabel(name);
    algorithmSelectElement.append(option);
  }
  const stored = sessionStorage.getItem(algorithmKey);
  algorithmSelectElement.value = Object.hasOwn(groupingAlgorithms, stored)
    ? stored
    : 'sharedAncestors';
}

// Build the ancestor sets afresh and group the profiles.
function buildAncestorGroups() {
  db.createAncestors();
  regroupProfiles();
}

// Group the profiles with the ancestor sets as they are, leaving out
// ancestors born before the grouping year limit.
function regroupProfiles() {
  ancestorGroups = groupingAlgorithms[algorithmSelectElement.value](
    profileList.filter((profile) => !excludedProfileIds.has(profile.id())),
    db,
    Number(groupingYearLimitElement.value),
  );
  console.log('Ancestor groups are', ancestorGroups);
  ungroupedProfileIds = display.ungroupedIds(ancestorGroups);
  displayProfileList();
  displayAncestorGroups();
}

function displayAncestorGroups() {
  const list = document.createElement('div');
  const memberIds = new Set(currentProfileIds());
  // Shared by all paths shown, so that ancestors are counted once.
  const knownAncestorsMemo = new Map();

  display.groupListEntries(ancestorGroups, db).forEach((entry, entryIndex) => {
    if (entryIndex > 0) {
      list.append(document.createElement('hr'));
    }
    const ancestorGroupsForDisplay = display.displayedAncestorGroups(entry, db);
    if (displayPathElement.value === 'tree') {
      ancestorGroupsForDisplay.forEach((ancestorGroup) => {
        list.append(
          descendantTreeSection(entry, ancestorGroup, knownAncestorsMemo),
        );
      });
      return;
    }
    if (displayPathElement.value !== 'path') {
      const section = document.createElement('section');
      section.className = 'common-ancestor-group';
      ancestorGroupsForDisplay.forEach((ancestorGroup) => {
        appendAncestorHeading(section, ancestorGroup);
      });
      const memberList = document.createElement('ul');
      entry.members.forEach((member) => {
        const item = document.createElement('li');
        item.textContent = displayName(member);
        memberList.append(item);
      });
      section.append(memberList);
      list.append(section);
      return;
    }

    ancestorGroupsForDisplay.forEach((ancestorGroup) => {
      const pathsByMember = entry.members.map((member) =>
        ancestorGroup.ancestors.flatMap((ancestor) =>
          display.pathsToAncestor(db, member, ancestor),
        ),
      );
      const section = document.createElement('section');
      section.className = 'common-ancestor-group';
      appendAncestorHeading(section, ancestorGroup);

      const pathList = document.createElement('ul');
      entry.members.forEach((member, index) => {
        const item = document.createElement('li');
        item.append(document.createTextNode(displayName(member)));
        const paths = pathsByMember[index];
        if (paths.length === 0) {
          item.append(' — path unavailable');
        } else {
          const visiblePaths = new Map();
          paths.forEach((path) => {
            const beforeAncestor = path.slice(1, -1);
            const key = beforeAncestor.map((person) => person.id()).join('/');
            if (!visiblePaths.has(key)) {
              visiblePaths.set(key, beforeAncestor);
            }
          });
          const pathList = [...visiblePaths.values()];
          pathList.forEach((path, pathIndex) => {
            if (pathList.length === 1) {
              item.append(': ');
            } else {
              item.append(document.createElement('br'), '↳ ');
            }
            if (path.length === 0) {
              item.append('parent');
            }
            path.forEach((person, personIndex) => {
              if (personIndex > 0) item.append(' → ');
              item.append(pathNameLink(person, memberIds));
            });
            const generation = path.length + 1;
            item.append(
              ' (' +
                display.ancestorFraction(
                  db.knownAncestorsAtGeneration(
                    member.id(),
                    generation,
                    knownAncestorsMemo,
                  ),
                  generation,
                ) +
                ')',
            );
          });
        }
        pathList.append(item);
      });
      section.append(pathList);
      list.append(section);
    });
  });

  groupListElement.innerHTML = '';
  groupListElement.appendChild(list);
}

// A section with the heading of ancestorGroup and, below it, the tree of
// descendants leading to the members of entry. A member reached by
// several paths is shown on each. memo is as for
// db.knownAncestorsAtGeneration.
function descendantTreeSection(entry, ancestorGroup, memo) {
  const section = document.createElement('section');
  section.className = 'common-ancestor-group';
  appendAncestorHeading(section, ancestorGroup);
  const memberIds = new Set(currentProfileIds());
  const { roots, unconnected } = display.descendantTree(
    db,
    entry.members,
    ancestorGroup.ancestors,
  );
  section.append(descendantTreeList(roots, 1, memberIds, memo));
  if (unconnected.length > 0) {
    const missing = document.createElement('p');
    missing.textContent =
      'Path unavailable: ' + unconnected.map(displayName).join(', ');
    section.append(missing);
  }
  return section;
}

// A nested list of tree nodes, generation generations below the
// ancestors. A line of single descendants is kept on one line, joined
// by arrows, to save space. Members are shown with the known ancestors
// at their generation, as on the paths.
function descendantTreeList(nodes, generation, memberIds, memo) {
  const list = document.createElement('ul');
  list.className = 'descendant-tree';
  nodes.forEach((node) => {
    const item = document.createElement('li');
    let gen = generation;
    appendTreeName(item, node, gen, memberIds, memo);
    while (node.children.length === 1) {
      node = node.children[0];
      gen++;
      item.append(' → ');
      appendTreeName(item, node, gen, memberIds, memo);
    }
    if (node.children.length > 0) {
      item.append(descendantTreeList(node.children, gen + 1, memberIds, memo));
    }
    list.append(item);
  });
  return list;
}

// Append the name of a tree node to item: a member in bold, without a
// link (the profile list links to it), with the known ancestors at
// generation; others as on the paths.
function appendTreeName(item, node, generation, memberIds, memo) {
  if (!node.isMember) {
    item.append(pathNameLink(node.person, memberIds));
    return;
  }
  const name = document.createElement('span');
  name.className = 'tree-member';
  name.textContent = displayName(node.person);
  item.append(
    name,
    ' (' +
      display.ancestorFraction(
        db.knownAncestorsAtGeneration(node.person.id(), generation, memo),
        generation,
      ) +
      ')',
  );
}

function appendAncestorHeading(section, ancestorGroup) {
  const heading = document.createElement('h3');
  ancestorGroup.ancestors.forEach((ancestor, index) => {
    if (index > 0) heading.append(' + ');
    heading.append(fullNameProfileLink(ancestor));
    if (ancestor.birth() !== undefined) {
      heading.append(' (' + ancestor.birth() + ')');
    }
    heading.append(' ', ancestorCount(ancestor));
  });
  section.append(heading);
}

// Export and import of database and groups to a file ==============

// Offer a JSON string to the user as a file download.
function downloadJson(json, fileName) {
  const blob = new Blob([json], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  a.click();
  URL.revokeObjectURL(url);
}

// Save the cache of Geni data and the groups as two files. The browser
// may ask whether to allow downloading several files.
function exportToFile() {
  const exported = exportToJsonStrings(
    db,
    groupStore,
    currentGroup,
    currentProfileIds(),
    currentExcludedIds(),
  );
  const now = new Date();
  downloadJson(exported.cache, display.cacheFileName(now));
  downloadJson(exported.groups, display.groupsFileName(now));
}

function saveGroupToFile() {
  const exported = exportGroupToJsonString(
    currentGroup,
    currentProfileIds(),
    db,
    currentExcludedIds(),
    groupNotesElement.value,
  );
  downloadJson(exported, display.groupFileName(currentGroup, new Date()));
}

// Merge the persons in a group file into the database, and make the
// group in the file the current group.
async function loadGroupFromFile(file) {
  let imported;
  try {
    imported = parseGroupExport(await file.text());
  } catch (error) {
    showErrorMessage('Could not load ' + file.name + ': ' + error.message);
    return;
  }
  const groupName = imported.groupName;
  if (
    (groupStore.has(groupName) || groupName === currentGroup) &&
    !confirm(
      'Replace the members of group "' +
        groupName +
        '" with those in ' +
        file.name +
        '?',
    )
  ) {
    return;
  }
  const result = mergeGroupImport(imported, db);
  saveCurrentGroupState();
  groupStore.save(groupName, result.ids);
  groupStore.saveNotes(groupName, imported.notes ?? '');
  groupStore.saveExcluded(groupName, result.excluded);
  selectGroup(groupName);
  buildAncestorGroups();
  await saveDatabaseSnapshot();
  groupFileMessage.innerText =
    `Loaded ${imported.persons.length} profiles ` +
    `(${result.ids.length} members and their ancestors): ` +
    `${result.added} new, ${result.replaced} updated from the file, ` +
    `${result.kept} kept as in the database`;
}

// Replace the cache, the groups, or both with the contents of the
// files: the cache file and the groups file saved by "Save to file", or
// one file from an older version that has both.
async function importFromFiles(files) {
  const names = files.map((file) => file.name).join(', ');
  let imported;
  try {
    imported = combineExports(
      await Promise.all(
        files.map(async (file) => parseExport(await file.text())),
      ),
    );
  } catch (error) {
    showErrorMessage('Could not load ' + names + ': ' + error.message);
    return;
  }
  const replaced = {
    database: 'persons' in imported,
    groups: 'groups' in imported,
  };
  const what = [
    replaced.database && 'the current database',
    replaced.groups && 'all groups',
  ]
    .filter(Boolean)
    .join(' and ');
  if (!confirm('Replace ' + what + ' with the contents of ' + names + '?')) {
    return;
  }
  const importedGroup = applyImport(imported, db, groupStore);
  // The files are replaced without reading them, so that a backup can
  // be restored also when a stored file is damaged.
  if (databaseUnreadable) {
    // The page did not finish starting: start it again from the new files.
    try {
      await databaseFile.replace(db, importedGroup ?? '', replaced);
    } catch (error) {
      showUnexpectedError('could not replace the database', error, true);
      return;
    }
    if (importedGroup !== undefined) {
      sessionStorage.setItem(currentGroupKey, importedGroup);
    }
    location.reload();
    return;
  }
  // The current group as shown on the page is replaced too, if the
  // groups are, so it is selected before saving.
  if (importedGroup !== undefined) {
    selectGroup(importedGroup);
  }
  buildAncestorGroups();
  saveCurrentGroupState();
  try {
    await databaseFile.replace(db, currentGroup, replaced);
  } catch (error) {
    showUnexpectedError('could not replace the database', error);
    return;
  }
  savedProfileAdditionCount = profileAdditionCount;
}

// Binding actions to buttons ======================================

groupSelectElement.addEventListener('change', async () => {
  startUserOperation();
  await switchToGroup(groupSelectElement.value);
});

loginToGeniButton.addEventListener('click', async () => {
  try {
    await connectToGeni();
  } catch (error) {
    console.log('Login failed', error);
  }
});

// Forget the login, for instance when Geni stops answering, so that the
// next operation asks for a new one. Fetching in progress is stopped.
logoutFromGeniButton.addEventListener('click', () => {
  client.logout();
  showLoginState();
  showErrorMessage('Not logged in', true);
});

groupNotesElement.addEventListener('input', () => {
  groupStore.saveNotes(currentGroup, groupNotesElement.value);
});

newGroupCreateButton.addEventListener('click', () => {
  startUserOperation();
  createNewGroup();
});

newGroupButton.addEventListener('click', () => {
  closeGroupBoxes();
  newGroupNameElement.value = '';
  newGroupBox.hidden = false;
  newGroupNameElement.focus();
});

newGroupNameElement.addEventListener('keydown', (event) => {
  if (event.key === 'Enter') {
    startUserOperation();
    createNewGroup();
  } else if (event.key === 'Escape') {
    cancelNewGroup();
  }
});

newGroupCancelButton.addEventListener('click', () => {
  cancelNewGroup();
});

saveGroupButton.addEventListener('click', () => {
  startUserOperation();
  saveGroupToFile();
});

loadGroupButton.addEventListener('click', () => {
  loadGroupInput.click();
});

loadGroupInput.addEventListener('change', async () => {
  const file = loadGroupInput.files[0];
  // Reset so that choosing the same file again triggers a new change event.
  loadGroupInput.value = '';
  if (file) {
    startUserOperation();
    await loadGroupFromFile(file);
  }
});

renameGroupButton.addEventListener('click', () => {
  closeGroupBoxes();
  renameGroupNameElement.value = currentGroup;
  renameGroupBox.hidden = false;
  renameGroupNameElement.select();
});

renameGroupOkButton.addEventListener('click', () => {
  startUserOperation();
  renameCurrentGroup();
});

renameGroupNameElement.addEventListener('keydown', (event) => {
  if (event.key === 'Enter') {
    startUserOperation();
    renameCurrentGroup();
  } else if (event.key === 'Escape') {
    closeGroupBoxes();
  }
});

renameGroupCancelButton.addEventListener('click', () => {
  closeGroupBoxes();
});

deleteGroupButton.addEventListener('click', () => {
  startUserOperation();
  deleteCurrentGroup();
});

// Suggestions for the "Add profile" field ==========================

// The suggestions shown under the field, and the one marked with the
// arrow keys (-1 for none).
let profileSuggestions = [];
let markedSuggestion = -1;

// The suggestions for the text in the field: members of any group whose
// names start with it, leaving out the members of the current group.
function suggestionsFor(text) {
  const persons = Object.values(groupStore.groups())
    .flat()
    .map((id) => db.get(id))
    .filter((person) => person);
  return display.profileSuggestions(
    text,
    persons,
    new Set(currentProfileIds()),
  );
}

function showProfileSuggestions(suggestions) {
  profileSuggestions = suggestions;
  markedSuggestion = -1;
  addProfileSuggestionsElement.replaceChildren(
    ...suggestions.map((suggestion, index) => {
      const item = document.createElement('li');
      item.id = 'add-profile-suggestion-' + index;
      item.setAttribute('role', 'option');
      item.innerText = display.suggestionText(suggestion);
      // Choosing on mousedown, and keeping the focus in the field, means
      // that no change event is sent for the half-typed name.
      item.addEventListener('mousedown', (event) => {
        event.preventDefault();
        chooseSuggestion(suggestion);
      });
      return item;
    }),
  );
  addProfileSuggestionsElement.hidden = suggestions.length === 0;
  addProfileElement.setAttribute(
    'aria-expanded',
    String(suggestions.length > 0),
  );
  addProfileElement.removeAttribute('aria-activedescendant');
}

function hideProfileSuggestions() {
  showProfileSuggestions([]);
}

function markSuggestion(index) {
  markedSuggestion = index;
  [...addProfileSuggestionsElement.children].forEach((item, i) =>
    item.classList.toggle('marked', i === index),
  );
  if (index >= 0) {
    addProfileElement.setAttribute(
      'aria-activedescendant',
      'add-profile-suggestion-' + index,
    );
  } else {
    addProfileElement.removeAttribute('aria-activedescendant');
  }
}

// Add the suggested person, as if their id had been pasted.
function chooseSuggestion(suggestion) {
  hideProfileSuggestions();
  addProfileElement.value = suggestion.id();
  startUserOperation();
  addProfile();
}

addProfileElement.addEventListener('input', () => {
  showProfileSuggestions(suggestionsFor(addProfileElement.value));
});

addProfileElement.addEventListener('keydown', (event) => {
  if (profileSuggestions.length === 0) {
    return;
  }
  const count = profileSuggestions.length;
  if (event.key === 'ArrowDown') {
    event.preventDefault();
    markSuggestion((markedSuggestion + 1) % count);
  } else if (event.key === 'ArrowUp') {
    event.preventDefault();
    markSuggestion(markedSuggestion <= 0 ? count - 1 : markedSuggestion - 1);
  } else if (event.key === 'Enter') {
    // Enter takes the marked suggestion, or the first one.
    event.preventDefault();
    chooseSuggestion(profileSuggestions[Math.max(markedSuggestion, 0)]);
  } else if (event.key === 'Escape') {
    hideProfileSuggestions();
  }
});

addProfileElement.addEventListener('blur', hideProfileSuggestions);

addProfileElement.addEventListener('change', async () => {
  console.log('Change event detected');
  // A name typed to find a suggestion is not a profile id; leaving the
  // field should not try to fetch it.
  if (suggestionsFor(addProfileElement.value).length > 0) {
    return;
  }
  startUserOperation();
  addProfile();
});

addProfileButton.addEventListener('click', async () => {
  console.log('Click detected');
  // With a name typed, add the first person suggested for it.
  const suggestions = suggestionsFor(addProfileElement.value);
  if (suggestions.length > 0) {
    chooseSuggestion(suggestions[0]);
    return;
  }
  startUserOperation();
  addProfile();
});

saveDatabaseButton.addEventListener('click', async () => {
  startUserOperation();
  await saveDatabaseSnapshot();
});

exportFileButton.addEventListener('click', () => {
  startUserOperation();
  exportToFile();
});

importFileButton.addEventListener('click', () => {
  importFileInput.click();
});

importFileInput.addEventListener('change', async () => {
  const files = [...importFileInput.files];
  // Reset so that choosing the same file again triggers a new change event.
  importFileInput.value = '';
  if (files.length > 0) {
    startUserOperation();
    await importFromFiles(files);
  }
});

buildTreeButton.addEventListener('click', async () => {
  startUserOperation();
  startTreeBuild();
  try {
    await buildTree(Number(yearLimitElement.value));
  } finally {
    finishTreeBuild();
  }
});

stopFetchingButton.addEventListener('click', () => {
  client.stop();
});

recalculateGroupsButton.addEventListener('click', () => {
  startUserOperation();
  buildAncestorGroups();
});

updatePartialProfilesButton.addEventListener('click', () => {
  startUserOperation();
  updatePartialProfiles();
});

initialsOnlyElement.addEventListener('change', () => {
  sessionStorage.setItem(initialsOnlyKey, initialsOnlyElement.checked);
  displayProfileList();
  displayAncestorGroups();
});

algorithmSelectElement.addEventListener('change', () => {
  startUserOperation();
  sessionStorage.setItem(algorithmKey, algorithmSelectElement.value);
  buildAncestorGroups();
});

// The ancestor sets do not change with the limit, so only regroup.
groupingYearLimitElement.addEventListener('input', () => {
  sessionStorage.setItem(groupingYearLimitKey, groupingYearLimitElement.value);
  groupingYearLimitValueElement.textContent = groupingYearLimitElement.value;
  regroupProfiles();
});

displayPathElement.addEventListener('change', () => {
  sessionStorage.setItem(displayPathKey, displayPathElement.value);
  displayAncestorGroups();
});

// ===== Initialize the page from last saved state ====
let groupsMigrated;
try {
  groupsMigrated = await databaseFile.load(db);
} catch (error) {
  // Don't go on with an empty database: stop starting the page here.
  // The file is left as it is. Waiting forever, rather than throwing,
  // keeps the browser from reporting the error as uncaught.
  databaseUnreadable = true;
  showUnexpectedError(
    'could not read the database; reload the page to try again, or ' +
      'restore a backup with "Load from file"',
    error,
    true,
  );
  await new Promise(() => {});
}
lastDatabaseSize = db.size();
profileAdditionCount = 0;
savedProfileAdditionCount = 0;
console.log('Database size', db.size());
displayAlgorithmSelect();
initialsOnlyElement.checked =
  sessionStorage.getItem(initialsOnlyKey) === 'true';
// The slider keeps a stored year within its range and steps; a stored
// value that is not a number is ignored, as the slider would otherwise
// go to the middle.
const storedGroupingYearLimit = sessionStorage.getItem(groupingYearLimitKey);
if (
  storedGroupingYearLimit !== null &&
  Number.isFinite(Number(storedGroupingYearLimit))
) {
  groupingYearLimitElement.value = storedGroupingYearLimit;
  groupingYearLimitValueElement.textContent = groupingYearLimitElement.value;
}
const storedDisplayPath = sessionStorage.getItem(displayPathKey);
// Ignore a stored value that is no longer one of the choices.
if (
  [...displayPathElement.options].some(
    (option) => option.value === storedDisplayPath,
  )
) {
  displayPathElement.value = storedDisplayPath;
}
// A reloaded tab keeps its group; a new tab takes the one saved in the
// groups file, if that group still exists.
const storedCurrentGroup = databaseFile.storedCurrentGroup;
selectGroup(
  sessionStorage.getItem(currentGroupKey) ??
    (storedCurrentGroup !== undefined && groupStore.has(storedCurrentGroup)
      ? storedCurrentGroup
      : ''),
);
buildAncestorGroups();
if (groupsMigrated) {
  // The groups were taken from local storage; save them in the file.
  await saveDatabaseSnapshot();
}
