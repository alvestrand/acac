// Functions working out what the page shows: texts, sort orders and the
// contents of the lists. They take the page's state as arguments and
// don't touch the document, so that they can be tested; index.js builds
// the elements from their results.

import { removeInnerParents } from './ancestor_finder.js';

// Names ============================================================

// The initials of a name, such as 'K. N. N.' for 'Kari Nilsdtr Nærum
// (Lode)'. Parts in parentheses (birth names) are left out.
function initials(name) {
  return (name ?? '')
    .replace(/\([^)]*\)/g, ' ')
    .split(/\s+/)
    .filter(Boolean)
    .map((word) => [...word][0].toUpperCase() + '.')
    .join(' ');
}

// Whether the name of person is hidden behind initials: only with
// initialsOnly, only for the persons in memberIds (the profiles in the
// group), and not when Geni says the profile is public. A profile
// without a "public" field counts as not public.
function hidesName(person, initialsOnly, memberIds) {
  return (
    initialsOnly &&
    memberIds.has(person.id()) &&
    person.attribute('public') !== true
  );
}

// The name of person as shown on the page. With initialsOnly, the
// non-public persons in memberIds are shown by their initials, so that
// a screenshot can be shared without showing who the matches are.
// Ancestors and public profiles keep their names.
function displayName(person, initialsOnly, memberIds) {
  if (hidesName(person, initialsOnly, memberIds)) {
    return initials(person.name());
  }
  return person.name();
}

// Known ancestor positions out of all, generation generations back,
// such as '44/128'.
function ancestorFraction(known, generation) {
  return `${known}/${2 ** generation}`;
}

// Profile suggestions =============================================

// Letters that are not split into a base letter and an accent, written
// as they are when the letter is not at hand, such as Nærum as Naerum.
const letterSpellings = { æ: 'ae', ø: 'o', œ: 'oe', ß: 'ss', ł: 'l', đ: 'd' };

// A name or search text made comparable: lower case, without accents.
function searchForm(text) {
  return (text ?? '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(/[æøœßłđ]/g, (letter) => letterSpellings[letter]);
}

// A name or search text made comparable for prefix matching: in
// searchForm, without leading spaces, and with runs of spaces as one.
function prefixForm(text) {
  return searchForm(text).trimStart().replace(/\s+/g, ' ');
}

// The persons whose names start with query, for the suggestions under
// the "Add profile" field. persons are the members of the groups.
// Only the start of the name is matched, ignoring case and accents.
// Persons whose ids are in skipIds (the members of the current group)
// are left out. Returns up to limit persons, each once, sorted by name.
function profileSuggestions(query, persons, skipIds, limit = 5) {
  const prefix = prefixForm(query);
  if (prefix === '') {
    return [];
  }
  const found = new Set(
    persons.filter(
      (person) =>
        !skipIds.has(person.id()) &&
        prefixForm(person.name()).startsWith(prefix),
    ),
  );
  return [...found]
    .sort((a, b) =>
      (a.name() ?? '').localeCompare(b.name() ?? '', undefined, {
        numeric: true,
      }),
    )
    .slice(0, limit);
}

// The text of a suggestion: the name and birth year, such as
// 'Kari Nilsdtr (1790)'.
function suggestionText(person) {
  const birth = person.birth() === undefined ? '' : ` (${person.birth()})`;
  return `${person.name()}${birth}`;
}

// The profile list ================================================

// The completeness index as shown in the profile list: -log2(1 - index),
// which is n for a tree complete to n generations back.
function formatCompleteness(index) {
  return (-Math.log2(1 - index)).toFixed(1);
}

// Ways of sorting the profile list, chosen by clicking a column heading.
// Each gives a sort key: names A to Z, most complete generations first.
const profileSortKeys = {
  name: (profile, db, memo) => profile.name() ?? '',
  generations: (profile, db, memo) => -db.completenessIndex(profile.id(), memo),
};

// The profiles sorted on column (a key of profileSortKeys), reversed if
// asked. If column is undefined, the profiles are kept in the order
// added. The list given is not changed.
function sortProfiles(profiles, column, reversed, db) {
  if (column === undefined) {
    return profiles;
  }
  const memo = new Map();
  const key = profileSortKeys[column];
  const keys = new Map(
    profiles.map((profile) => [profile, key(profile, db, memo)]),
  );
  const direction = reversed ? -1 : 1;
  return profiles.toSorted((a, b) => {
    const keyA = keys.get(a);
    const keyB = keys.get(b);
    const order =
      typeof keyA === 'string' ? keyA.localeCompare(keyB) : keyA - keyB;
    return direction * order;
  });
}

// The sort state after clicking the heading of column: the same column
// again reverses the order, another one sorts on it.
function nextSortState(column, sortColumn, reversed) {
  return column === sortColumn
    ? { column, reversed: !reversed }
    : { column, reversed: false };
}

// The arrow after the heading of column: shown on the column sorted on.
function sortIndicator(column, sortColumn, reversed) {
  if (column !== sortColumn) {
    return '';
  }
  return reversed ? ' ▲' : ' ▼';
}

// The class of a profile's row in the list: 'excluded' if excluded from
// matching, otherwise 'ungrouped' if alone in its group, or ''.
function profileRowClass(id, excludedIds, ungroupedIds) {
  if (excludedIds.has(id)) {
    return 'excluded';
  }
  if (ungroupedIds.has(id)) {
    return 'ungrouped';
  }
  return '';
}

// Ancestor counts =================================================

// Compare the ancestor ids last shown for a profile with the current
// ones. Fetching should only add ancestors, so if there are fewer now,
// returns the ids lost and the suspects: persons still in the tree with
// fewer parent links than parent URLs, where the tree was most likely
// cut. Persons whose parents have not been fetched (parents undefined)
// are not suspects, since that is normal at the "back to" year limit.
// Returns undefined if the count did not go down.
function ancestorCountDrop(previous, current, profileId, db) {
  if (previous === undefined || current.size >= previous.size) {
    return undefined;
  }
  const suspects = [profileId, ...current]
    .map((id) => db.get(id))
    .filter(
      (person) =>
        person?.parents !== undefined &&
        [person.father(), person.mother()].filter(Boolean).length <
          person.parents.length,
    )
    .map((person) => person.id());
  return { lost: [...previous.difference(current)], suspects };
}

// The group list ==================================================

// The ids of the profiles alone in their group.
function ungroupedIds(groups) {
  return new Set(
    groups
      .filter((group) => group.persons.length === 1)
      .map((group) => group.persons[0].id()),
  );
}

// What the group list shows: for each group of more than one profile,
// its members and the ancestors to list (a Set of persons), leaving out
// those that are parents of others listed. People who share no ancestors with anyone
// are left out.
function groupListEntries(groups, db) {
  return groups
    .filter((group) => group.persons.length > 1)
    .map((group) => ({
      members: group.persons,
      ancestors: removeInnerParents(db, group.ancestors),
    }));
}

// The profiles split into sections: first the members of each group of
// more than one, the groups in their order, then one section of the
// others. Within a section the order is that of profiles. A profile in
// several groups stays with the first. Empty sections are left out.
function profileSections(profiles, groups) {
  const placed = new Set();
  const sections = groups
    .filter((group) => group.persons.length > 1)
    .map((group) => {
      const members = new Set(group.persons.map((person) => person.id()));
      const section = profiles.filter(
        (profile) => members.has(profile.id()) && !placed.has(profile.id()),
      );
      section.forEach((profile) => placed.add(profile.id()));
      return section;
    });
  sections.push(profiles.filter((profile) => !placed.has(profile.id())));
  return sections.filter((section) => section.length > 0);
}

// Find every distinct known parent path from a member to an ancestor.
function pathsToAncestor(db, member, ancestor) {
  const paths = [];
  function followParents(person, path, visited) {
    if (person.id() === ancestor.id()) {
      paths.push(path);
      return;
    }
    for (const parentId of [person.father(), person.mother()]) {
      const parent = db.get(parentId);
      if (
        parent &&
        !visited.has(parent.id()) &&
        (parent.id() === ancestor.id() || parent.ancestors().has(ancestor.id()))
      ) {
        followParents(
          parent,
          [...path, parent],
          new Set([...visited, parent.id()]),
        );
      }
    }
  }
  followParents(member, [member], new Set([member.id()]));
  return paths;
}

// The descendants of ancestors (one person or a couple) that lead to
// members, as a tree with the ancestors' children at the top. Each node
// is { person, isMember, children }; the end of every path is a member
// node. A person reached by several paths, such as a member descended
// from the couple through two children, gets a node on each, so that
// the result is a tree. Members with no known path are listed in
// unconnected.
function descendantTree(db, members, ancestors) {
  const roots = [];
  const unconnected = [];
  members.forEach((member) => {
    const paths = ancestors.flatMap((ancestor) =>
      pathsToAncestor(db, member, ancestor),
    );
    if (paths.length === 0) {
      unconnected.push(member);
      return;
    }
    paths.forEach((path) => {
      // From the ancestor's child down to the member.
      const descendants = path.slice(0, -1).reverse();
      let level = roots;
      descendants.forEach((person, index) => {
        let node = level.find((known) => known.person.id() === person.id());
        if (!node) {
          node = { person, isMember: false, children: [] };
          level.push(node);
        }
        if (index === descendants.length - 1) {
          node.isMember = true;
        }
        level = node.children;
      });
    });
  });
  return { roots, unconnected };
}

// The cached tree does not retain union records, so treat two common
// ancestors as a couple when they are recorded as the parents of a known
// descendant of this group.
function areCoParents(db, first, second, descendantIds) {
  for (const id of descendantIds) {
    const child = db.get(id);
    const parents = [child?.father(), child?.mother()]
      .filter(Boolean)
      .map((parentId) => db.currentId(parentId));
    if (parents.includes(first.id()) && parents.includes(second.id())) {
      return true;
    }
  }
  return false;
}

function coupleOrder(first, second) {
  if (first.gender() === 'male' && second.gender() === 'female') {
    return [first, second];
  }
  if (first.gender() === 'female' && second.gender() === 'male') {
    return [second, first];
  }
  return [first, second];
}

// Combine displayed ancestors who are known co-parents. A couple is one
// display entry, so its descendants and paths are shown only once.
function displayedAncestorGroups(entry, db) {
  const ancestors = [...entry.ancestors];
  const descendantIds = new Set(
    entry.members.flatMap((member) => [
      member.id(),
      ...db.ancestorIds(member.id()),
    ]),
  );
  const used = new Set();
  const result = [];
  ancestors.forEach((ancestor, index) => {
    if (used.has(ancestor.id())) return;
    const partner = ancestors
      .slice(index + 1)
      .find(
        (candidate) =>
          !used.has(candidate.id()) &&
          areCoParents(db, ancestor, candidate, descendantIds),
      );
    if (partner) {
      const [husband, wife] = coupleOrder(ancestor, partner);
      used.add(ancestor.id());
      used.add(partner.id());
      result.push({ ancestors: [husband, wife] });
    } else {
      used.add(ancestor.id());
      result.push({ ancestors: [ancestor] });
    }
  });
  return result;
}

// Menu text for each of groupingAlgorithms.
const algorithmLabels = {
  sharedAncestors: 'Most shared ancestors',
  kinship: 'Kinship (closer ancestors count more)',
  closestAncestor: 'Closest common ancestor',
  rootDescendants: 'Root ancestor with most descendants',
};
// The ones that merge the most complete trees first have the label of
// the same scoring with this added.
const completenessSuffix = 'Completeness';
const completenessLabel = ' + consider completeness';

function algorithmLabel(name) {
  if (name.endsWith(completenessSuffix)) {
    const base = name.slice(0, -completenessSuffix.length);
    if (Object.hasOwn(algorithmLabels, base)) {
      return algorithmLabels[base] + completenessLabel;
    }
  }
  return algorithmLabels[name] ?? name;
}

// Messages and file names =========================================

// The message after building the tree of the profile named name.
function treeBuildingResult(name, stopped) {
  return (stopped ? 'Stopped' : 'Finished') + ' tree building for ' + name;
}

// A date as YYYY-MM-DD (in UTC), for file names.
function dateStamp(date) {
  return date.toISOString().slice(0, 10);
}

// The names of the files for saving the whole database: the cache of
// Geni data and the groups.
function cacheFileName(date) {
  return 'acac-Cache-' + dateStamp(date) + '.json';
}

function groupsFileName(date) {
  return 'acac-Groups-' + dateStamp(date) + '.json';
}

// The name of the file for saving the group named groupName.
function groupFileName(groupName, date) {
  return (
    'acac-group-' +
    (groupName === '' ? 'unnamed' : groupName) +
    '-' +
    dateStamp(date) +
    '.json'
  );
}

// Kinship matrix ====================================================

// The kinship of each pair of profiles, the expected share of their
// ancestry in common: each most recent common ancestor, reached g1
// generations up from one profile and g2 from the other, adds
// 2^-(g1+g2), so a parent and child, or two full siblings, have 1/2
// and first cousins 1/8. A profile counts as its own ancestor at
// distance 0. Only the most recent common ancestors count, those who
// are not ancestors of another common ancestor, since their own
// ancestors lie on the same lines. With several paths to an ancestor,
// the shortest is used.
//
// distances maps a profile id to a Map of ancestor id -> generations
// up, without the profile itself; ancestorIds maps a profile id to its
// set of ancestor ids. Returns rows, where rows[i][j] describes
// profiles[i] and profiles[j]: kinship, the number shared of the
// ancestors of profiles[i] that profiles[j] has or is, and the number
// total of them, and closest,
// the generations up to the closest common ancestor from profiles[i]
// and profiles[j], or undefined if there is none.
function kinshipMatrix(profiles, distances, ancestorIds) {
  const ids = profiles.map((profile) => profile.id());
  const ups = ids.map((id) => new Map([[id, 0], ...distances(id)]));
  const ancestors = ids.map((id) => ancestorIds(id));
  return ids.map((rowId, i) =>
    ids.map((columnId, j) => {
      const common = [...ups[i].keys()].filter((id) => ups[j].has(id));
      const older = new Set();
      common.forEach((id) =>
        ancestorIds(id).forEach((ancestor) => older.add(ancestor)),
      );
      let kinship = 0;
      let closest;
      common
        .filter((id) => !older.has(id))
        .forEach((id) => {
          const up = [ups[i].get(id), ups[j].get(id)];
          kinship += 2 ** -(up[0] + up[1]);
          if (
            closest === undefined ||
            up[0] + up[1] < closest[0] + closest[1]
          ) {
            closest = up;
          }
        });
      // The column's profile counts as its own ancestor here too.
      const shared = [...ancestors[i]].filter(
        (id) => id === columnId || ancestors[j].has(id),
      );
      return {
        kinship,
        shared: shared.length,
        total: ancestors[i].size,
        closest,
      };
    }),
  );
}

// Colors of the matrix cells, from the closest kinship to the most
// remote one; no kinship is white. Each step is two generations of
// distance: parent, child, sibling and grandparent in the first,
// cousins in the next ones.
const kinshipColors = [
  [0, 97, 0],
  [34, 125, 34],
  [78, 156, 78],
  [124, 187, 124],
  [160, 213, 160],
  [198, 239, 206],
];
const kinshipLabels = [
  'parent, child, sibling, grandparent',
  'cousin, aunt or uncle',
  'second cousin',
  'third cousin',
  'fourth cousin',
  'more remote',
];

// The index in kinshipColors for a kinship above zero, where -log2 of
// it is the distance in steps through the common ancestors.
function kinshipBand(kinship) {
  const distance = -Math.log2(kinship);
  return Math.min(kinshipColors.length - 1, Math.ceil(distance / 2 - 1e-9) - 1);
}

// The background color of a matrix cell for a pair with kinship.
function kinshipCellColor(kinship) {
  if (kinship <= 0) {
    return 'rgb(255, 255, 255)';
  }
  return `rgb(${kinshipColors[Math.max(0, kinshipBand(kinship))].join(', ')})`;
}

// The text of the matrix cell's pop-up: shared/total ancestors of the
// row's profile, and how far up the closest common ancestor is. A
// closest ancestor that is the row's profile, or the column's, or a
// parent of both, is named as the relation of the row's profile to the
// column's: parent, child, sibling, grandparent or grandchild.
function kinshipCellTitle(cell) {
  const counts = `${cell.shared}/${cell.total}`;
  if (cell.closest === undefined) {
    return counts;
  }
  const [up, down] = cell.closest;
  const relation = {
    '0,1': 'parent',
    '1,0': 'child',
    '1,1': 'sibling',
    '0,2': 'grandparent',
    '2,0': 'grandchild',
  }[`${up},${down}`];
  if (relation) {
    return `${counts}, ${relation}`;
  }
  return `${counts}, closest common ancestor ${up} and ${down} generations up`;
}

export {
  profileSections,
  kinshipMatrix,
  kinshipColors,
  kinshipLabels,
  kinshipCellColor,
  kinshipCellTitle,
  initials,
  hidesName,
  displayName,
  profileSuggestions,
  suggestionText,
  formatCompleteness,
  ancestorFraction,
  sortProfiles,
  nextSortState,
  sortIndicator,
  profileRowClass,
  ancestorCountDrop,
  ungroupedIds,
  groupListEntries,
  pathsToAncestor,
  descendantTree,
  displayedAncestorGroups,
  algorithmLabel,
  treeBuildingResult,
  dateStamp,
  cacheFileName,
  groupsFileName,
  groupFileName,
};
