// Conversion of the database and the groups to and from JSON strings,
// used for saving to and loading from files. They are saved as two
// files, so that the cache of Geni data and what the user entered stay
// apart: the cache file holds the persons, and the groups file the
// groups and the current group. Files of older versions hold both in
// one file, which can still be loaded.
// In the groups file, each group is an object with its members (a list
// of person ids), its notes, and the ids of the members excluded from
// matching. Files from older versions have each group as a list of
// members, with the excluded ones under excluded and the notes under
// groupNotes, as maps of group name -> list of ids and text; older
// files may have none of these, or person records instead of ids.

import { profileIds } from './groups.js';

// Represent the database and all groups in the GroupStore as two JSON
// strings, { cache, groups }. The current group is included in the
// groups even if it has not been saved.
function exportToJsonStrings(
  db,
  groupStore,
  currentGroup,
  currentProfileIds,
  currentExcludedIds = [],
) {
  const groups = {};
  for (const name of groupStore.names(currentGroup)) {
    groups[name] =
      name === currentGroup
        ? {
            members: currentProfileIds,
            notes: groupStore.notes(name),
            excluded: currentExcludedIds,
          }
        : {
            members: groupStore.entries(name),
            notes: groupStore.notes(name),
            excluded: groupStore.excluded(name),
          };
  }
  return {
    cache: JSON.stringify(db.toJsonObject(), null, 2),
    groups: JSON.stringify({ groups, currentGroup }, null, 2),
  };
}

function isObject(value) {
  return typeof value === 'object' && value !== null;
}

// Parse a string produced by exportToJsonStrings, or a file of an older
// version with both. The result has persons if the file holds the
// cache, and groups if it holds the groups.
// Throws an Error if the string is neither.
function parseExport(data) {
  const imported = JSON.parse(data);
  if (
    !isObject(imported) ||
    !(isObject(imported.persons) || isObject(imported.groups)) ||
    ('persons' in imported && !isObject(imported.persons)) ||
    ('groups' in imported && !isObject(imported.groups))
  ) {
    throw new Error('Not a saved cache or groups file');
  }
  return imported;
}

// Put the results of parseExport for several files together, for
// applyImport. Throws an Error if two files hold the same part.
function combineExports(parsedFiles) {
  const combined = {};
  for (const parsed of parsedFiles) {
    for (const part of ['persons', 'groups']) {
      if (part in parsed && part in combined) {
        throw new Error(
          'Two of the files hold the ' +
            (part === 'persons' ? 'cache' : 'groups'),
        );
      }
    }
    Object.assign(combined, parsed);
  }
  return combined;
}

// The groups of the result of parseExport or combineExports, in either
// format, as an object of name -> { members, notes, excluded }, where
// members and excluded are lists of ids.
// Files from older versions may have person records instead of ids
// in the groups; these are converted to ids.
function importedGroups(imported) {
  const groups = {};
  for (const [name, group] of Object.entries(imported.groups)) {
    if (Array.isArray(group)) {
      groups[name] = {
        members: profileIds(group),
        notes: imported.groupNotes?.[name] ?? '',
        excluded: imported.excluded?.[name] ?? [],
      };
    } else {
      groups[name] = {
        members: profileIds(group.members ?? []),
        notes: group.notes ?? '',
        excluded: group.excluded ?? [],
      };
    }
  }
  return groups;
}

// Replace the contents of the database with the persons, and all
// groups in the GroupStore with the groups, of the result of
// parseExport or combineExports; a part the import lacks is left as it
// is. Returns the name of the current group to select, or undefined if
// the import has no groups.
function applyImport(imported, db, groupStore) {
  if ('persons' in imported) {
    db.clear();
    db.fromJsonObject(imported);
  }
  if (!('groups' in imported)) {
    return undefined;
  }
  for (const name of Object.keys(groupStore.groups())) {
    groupStore.remove(name);
  }
  for (const [name, group] of Object.entries(importedGroups(imported))) {
    groupStore.save(name, group.members);
    groupStore.saveExcluded(name, group.excluded);
    groupStore.saveNotes(name, group.notes);
  }
  return imported.currentGroup ?? '';
}

// A single group can also be saved to its own file, so that work on it
// can be continued elsewhere. The file holds the group name, the member
// ids in group order, the ids of the members excluded from matching
// (missing in files from older versions), and the person records of the
// members and all their ancestors found so far.

// The members and all their known ancestors, as Person objects,
// each person once. Follows the father and mother links in the database.
function groupPersons(memberIds, db) {
  let ids = new Set(memberIds.filter((id) => db.get(id)));
  for (const id of memberIds) {
    ids = ids.union(db.ancestorIds(id));
  }
  return [...ids].map((id) => db.get(id));
}

// Represent a group as a JSON string.
function exportGroupToJsonString(
  groupName,
  memberIds,
  db,
  excludedIds = [],
  notes = '',
) {
  return JSON.stringify(
    {
      groupName: groupName,
      members: memberIds,
      excluded: excludedIds,
      notes: notes,
      persons: groupPersons(memberIds, db),
    },
    null,
    2,
  );
}

// Parse a string produced by exportGroupToJsonString.
// Throws an Error if the string is not a valid group file.
function parseGroupExport(data) {
  const imported = JSON.parse(data);
  if (
    !imported ||
    typeof imported.groupName !== 'string' ||
    !Array.isArray(imported.members) ||
    !imported.members.every((id) => typeof id === 'string') ||
    (imported.excluded !== undefined &&
      !(
        Array.isArray(imported.excluded) &&
        imported.excluded.every((id) => typeof id === 'string')
      )) ||
    (imported.notes !== undefined && typeof imported.notes !== 'string') ||
    !Array.isArray(imported.persons) ||
    !imported.persons.every(
      (person) =>
        typeof person?.id === 'string' &&
        typeof person.attributes === 'object' &&
        person.attributes !== null,
    )
  ) {
    throw new Error('Not a saved group');
  }
  return imported;
}

// Merge the persons from parseGroupExport into the database.
// Persons are merged by Database.mergeRecord. Persons known to be merged
// into others on Geni are left out, and ids in the file are changed to
// the ids those persons were merged into.
// Returns the member ids in group order, the ids of the members excluded
// from matching, and how many persons were added, replaced and kept.
function mergeGroupImport(imported, db) {
  const ids = [...new Set(imported.members.map((id) => db.currentId(id)))];
  const excluded = new Set(
    (imported.excluded ?? []).map((id) => db.currentId(id)),
  );
  const result = {
    ids: ids,
    excluded: ids.filter((id) => excluded.has(id)),
    added: 0,
    replaced: 0,
    kept: 0,
  };
  for (const original of imported.persons) {
    result[
      db.mergeRecord(original.id, original.attributes, original.parents)
    ]++;
  }
  return result;
}

export {
  exportToJsonStrings,
  parseExport,
  combineExports,
  importedGroups,
  applyImport,
  exportGroupToJsonString,
  parseGroupExport,
  mergeGroupImport,
};
