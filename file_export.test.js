import { Database } from './database.js';
import { GroupStore } from './groups.js';
import {
  exportToJsonStrings,
  parseExport,
  combineExports,
  applyImport,
  exportGroupToJsonString,
  parseGroupExport,
  mergeGroupImport,
} from './file_export.js';

// The cache and groups files saved by exportToJsonStrings, put together
// as one parsed file, like the one file of older versions.
function exportToJsonString(...args) {
  const exported = exportToJsonStrings(...args);
  return JSON.stringify(
    combineExports([parseExport(exported.cache), parseExport(exported.groups)]),
  );
}

function makeSourceState() {
  const db = new Database();
  const father = db.addWithAttributes('g1', {
    id: 'profile-1',
    name: 'Father',
  });
  const child = db.addWithAttributes('g2', { id: 'profile-2', name: 'Child' });
  child.setFather('g1');
  child.parents = ['https://www.geni.com/api/profile-1'];
  const groupStore = new GroupStore();
  groupStore.save('saved', ['g1']);
  groupStore.save('ids', ['g2']);
  return { db, groupStore, father };
}

test('Export and import round trip restores persons and groups', () => {
  const { db, groupStore } = makeSourceState();
  groupStore.saveNotes('saved', 'Remember this family');
  const exported = exportToJsonString(db, groupStore, 'current', ['g2']);

  const db2 = new Database();
  const groupStore2 = new GroupStore();
  const currentGroup = applyImport(parseExport(exported), db2, groupStore2);

  expect(currentGroup).toBe('current');
  expect(db2.size()).toBe(2);
  const restoredChild = db2.get('g2');
  expect(restoredChild.name()).toBe('Child');
  expect(restoredChild.father()).toBe('g1');
  expect(restoredChild.parents).toStrictEqual([
    'https://www.geni.com/api/profile-1',
  ]);
  expect(db2.getByIdAttribute('profile-1').name()).toBe('Father');

  const groups = groupStore2.groups();
  expect(Object.keys(groups).sort()).toStrictEqual(['current', 'ids', 'saved']);
  expect(groups.saved).toStrictEqual(['g1']);
  expect(groupStore2.notes('saved')).toBe('Remember this family');
  expect(groups.current).toStrictEqual(['g2']);
});

test('Export includes current group even when not in storage', () => {
  const { db } = makeSourceState();
  const exported = exportToJsonString(db, new GroupStore(), 'unsaved', ['g2']);
  const parsed = parseExport(exported);
  expect(Object.keys(parsed.groups)).toStrictEqual(['unsaved']);
  expect(parsed.currentGroup).toBe('unsaved');
});

test('Import replaces existing persons and groups', () => {
  const { db, groupStore } = makeSourceState();
  const exported = exportToJsonString(db, groupStore, 'current', ['g2']);

  const db2 = new Database();
  db2.addWithAttributes('old', { id: 'profile-old', name: 'Old' });
  const groupStore2 = new GroupStore();
  groupStore2.save('stale', []);
  applyImport(parseExport(exported), db2, groupStore2);

  expect(db2.get('old')).toBeUndefined();
  expect(db2.getByIdAttribute('profile-old')).toBeUndefined();
  expect(db2.size()).toBe(2);
  expect(groupStore2.has('stale')).toBe(false);
});

test('Exported groups hold ids, notes and excluded members in each group', () => {
  const { db, groupStore } = makeSourceState();
  groupStore.saveNotes('saved', 'Remember this family');
  groupStore.saveExcluded('saved', ['g1']);
  const parsed = parseExport(
    exportToJsonString(db, groupStore, 'current', ['g2']),
  );
  expect(parsed.groups).toStrictEqual({
    saved: { members: ['g1'], notes: 'Remember this family', excluded: ['g1'] },
    ids: { members: ['g2'], notes: '', excluded: [] },
    current: { members: ['g2'], notes: '', excluded: [] },
  });
  expect(parsed.excluded).toBeUndefined();
  expect(parsed.groupNotes).toBeUndefined();
});

test('Import accepts files with whole person records in groups', () => {
  const { db, father } = makeSourceState();
  const oldFormat = JSON.stringify({
    ...db.toJsonObject(),
    groups: { old: [father] },
    currentGroup: 'old',
  });
  const groupStore2 = new GroupStore();
  applyImport(parseExport(oldFormat), new Database(), groupStore2);
  expect(groupStore2.entries('old')).toStrictEqual(['g1']);
});

test('parseExport rejects invalid JSON', () => {
  expect(() => parseExport('not json')).toThrow();
});

test('parseExport rejects JSON that is not an export', () => {
  const message = 'Not a saved cache or groups file';
  expect(() => parseExport('null')).toThrow(message);
  expect(() => parseExport('{}')).toThrow(message);
  expect(() => parseExport('{"persons": 5}')).toThrow(message);
  expect(() => parseExport('{"persons": {}, "groups": null}')).toThrow(message);
});

test('the cache and the groups are saved as two separate files', () => {
  const { db, groupStore } = makeSourceState();
  groupStore.saveNotes('saved', 'Remember this family');
  const exported = exportToJsonStrings(db, groupStore, 'current', ['g2']);

  const cache = parseExport(exported.cache);
  expect(Object.keys(cache).sort()).toStrictEqual(['merged', 'persons']);
  expect(Object.keys(cache.persons).sort()).toStrictEqual(['g1', 'g2']);

  const groups = parseExport(exported.groups);
  expect(Object.keys(groups).sort()).toStrictEqual(['currentGroup', 'groups']);
  expect(groups.currentGroup).toBe('current');
  expect(groups.groups.saved.notes).toBe('Remember this family');

  const db2 = new Database();
  const groupStore2 = new GroupStore();
  const currentGroup = applyImport(
    combineExports([cache, groups]),
    db2,
    groupStore2,
  );
  expect(currentGroup).toBe('current');
  expect(db2.size()).toBe(2);
  expect(groupStore2.entries('saved')).toStrictEqual(['g1']);
  expect(groupStore2.notes('saved')).toBe('Remember this family');
});

test('a file with only the cache leaves the groups as they are', () => {
  const { db, groupStore } = makeSourceState();
  const { cache } = exportToJsonStrings(db, groupStore, 'current', ['g2']);
  const db2 = new Database();
  db2.addWithAttributes('old', { id: 'profile-old', name: 'Old' });
  const groupStore2 = new GroupStore();
  groupStore2.save('mine', ['old']);
  expect(applyImport(parseExport(cache), db2, groupStore2)).toBeUndefined();
  expect(db2.get('old')).toBeUndefined();
  expect(db2.size()).toBe(2);
  expect(groupStore2.entries('mine')).toStrictEqual(['old']);
});

test('a file with only the groups leaves the database as it is', () => {
  const { db, groupStore } = makeSourceState();
  const { groups } = exportToJsonStrings(db, groupStore, 'current', ['g2']);
  const db2 = new Database();
  db2.addWithAttributes('old', { id: 'profile-old', name: 'Old' });
  const groupStore2 = new GroupStore();
  groupStore2.save('mine', ['old']);
  expect(applyImport(parseExport(groups), db2, groupStore2)).toBe('current');
  expect(db2.get('old')).toBeDefined();
  expect(db2.size()).toBe(1);
  expect(groupStore2.has('mine')).toBe(false);
  expect(groupStore2.entries('saved')).toStrictEqual(['g1']);
});

test('combineExports rejects two files with the same part', () => {
  const { db, groupStore } = makeSourceState();
  const exported = exportToJsonStrings(db, groupStore, 'current', ['g2']);
  const cache = parseExport(exported.cache);
  const groups = parseExport(exported.groups);
  expect(() => combineExports([cache, cache])).toThrow(
    'Two of the files hold the cache',
  );
  expect(() => combineExports([groups, groups])).toThrow(
    'Two of the files hold the groups',
  );
});

function makeFamily() {
  const db = new Database();
  db.addWithAttributes('gf', { id: 'profile-gf', name: 'Grandfather' });
  db.addWithAttributes('f', { id: 'profile-f', name: 'Father', father: 'gf' });
  db.addWithAttributes('m', { id: 'profile-m', name: 'Mother' });
  const child = db.addWithAttributes('c', {
    id: 'profile-c',
    name: 'Child',
    father: 'f',
    mother: 'm',
  });
  child.parents = [
    'https://www.geni.com/api/profile-f',
    'https://www.geni.com/api/profile-m',
  ];
  db.addWithAttributes('cousin', {
    id: 'profile-cousin',
    name: 'Cousin',
    father: 'f',
  });
  db.addWithAttributes('other', { id: 'profile-other', name: 'Unrelated' });
  return db;
}

test('Group export contains members and all their ancestors', () => {
  const db = makeFamily();
  const parsed = parseGroupExport(
    exportGroupToJsonString('family', ['c', 'cousin'], db),
  );
  expect(parsed.groupName).toBe('family');
  expect(parsed.members).toStrictEqual(['c', 'cousin']);
  expect(parsed.persons.map((person) => person.id).sort()).toStrictEqual([
    'c',
    'cousin',
    'f',
    'gf',
    'm',
  ]);
});

test('Group export and import round trip restores the tree', () => {
  const exported = exportGroupToJsonString(
    'family',
    ['c', 'cousin'],
    makeFamily(),
  );
  const db = new Database();
  const result = mergeGroupImport(parseGroupExport(exported), db);

  expect(result).toStrictEqual({
    ids: ['c', 'cousin'],
    excluded: [],
    added: 5,
    replaced: 0,
    kept: 0,
  });
  const child = db.get('c');
  expect(child.father()).toBe('f');
  expect(child.mother()).toBe('m');
  expect(child.parents).toStrictEqual([
    'https://www.geni.com/api/profile-f',
    'https://www.geni.com/api/profile-m',
  ]);
  expect(db.getByIdAttribute('profile-gf').name()).toBe('Grandfather');
  db.createAncestors();
  expect([...child.ancestors()].sort()).toStrictEqual(['f', 'gf', 'm']);
});

test('Group import replaces a person only if the file record is newer', () => {
  const source = new Database();
  source.addWithAttributes('newer', {
    name: 'Newer in file',
    updated_at: '200',
  });
  source.addWithAttributes('older', {
    name: 'Older in file',
    updated_at: '100',
  });
  source.addWithAttributes('same', { name: 'Same in file', updated_at: '150' });
  source.addWithAttributes('stamped', {
    name: 'Stamped in file',
    updated_at: '100',
  });
  source.addWithAttributes('unstamped', { name: 'Unstamped in file' });
  const exported = exportGroupToJsonString(
    'group',
    ['newer', 'older', 'same', 'stamped', 'unstamped'],
    source,
  );

  const db = new Database();
  db.addWithAttributes('newer', { name: 'Newer in db', updated_at: '150' });
  db.addWithAttributes('older', { name: 'Older in db', updated_at: '150' });
  db.addWithAttributes('same', { name: 'Same in db', updated_at: '150' });
  db.addWithAttributes('stamped', { name: 'Unstamped in db' });
  db.addWithAttributes('unstamped', {
    name: 'Stamped in db',
    updated_at: '100',
  });
  const result = mergeGroupImport(parseGroupExport(exported), db);

  expect(result.replaced).toBe(2);
  expect(result.kept).toBe(3);
  expect(db.get('newer').name()).toBe('Newer in file');
  expect(db.get('older').name()).toBe('Older in db');
  expect(db.get('same').name()).toBe('Same in db');
  expect(db.get('stamped').name()).toBe('Stamped in file');
  expect(db.get('unstamped').name()).toBe('Stamped in db');
});

test('Group import keeps parent links found in only one record', () => {
  const source = new Database();
  source.addWithAttributes('f', { name: 'Father' });
  source.addWithAttributes('m', { name: 'Mother' });
  // Newer in file, but without the mother link the database has.
  source.addWithAttributes('a', {
    name: 'A in file',
    updated_at: '200',
    father: 'f',
  });
  // Older in file, but with links and parents the database lacks.
  const b = source.addWithAttributes('b', {
    name: 'B in file',
    updated_at: '100',
    father: 'f',
    mother: 'm',
  });
  b.parents = ['https://www.geni.com/api/profile-f'];
  const exported = exportGroupToJsonString('group', ['a', 'b'], source);

  const db = new Database();
  db.addWithAttributes('m', { name: 'Mother' });
  const a = db.addWithAttributes('a', {
    name: 'A in db',
    updated_at: '100',
    mother: 'm',
  });
  a.parents = ['https://www.geni.com/api/profile-m'];
  db.addWithAttributes('b', { name: 'B in db', updated_at: '200' });
  db.createAncestors();
  mergeGroupImport(parseGroupExport(exported), db);

  const newA = db.get('a');
  expect(newA.name()).toBe('A in file');
  expect(newA.father()).toBe('f');
  expect(newA.mother()).toBe('m');
  expect(newA.parents).toStrictEqual(['https://www.geni.com/api/profile-m']);
  const newB = db.get('b');
  expect(newB.name()).toBe('B in db');
  expect(newB.father()).toBe('f');
  expect(newB.mother()).toBe('m');
  expect(newB.attribute('father')).toBe('f');
  expect(newB.parents).toStrictEqual(['https://www.geni.com/api/profile-f']);
  // Ancestor sets built before the merge are recalculated.
  db.createAncestors();
  expect([...newB.ancestors()].sort()).toStrictEqual(['f', 'm']);
});

test('parseGroupExport rejects JSON that is not a group file', () => {
  expect(() => parseGroupExport('not json')).toThrow();
  expect(() => parseGroupExport('null')).toThrow('Not a saved group');
  expect(() => parseGroupExport('{"members": [], "persons": []}')).toThrow(
    'Not a saved group',
  );
  expect(() => parseGroupExport('{"groupName": "g", "persons": []}')).toThrow(
    'Not a saved group',
  );
  expect(() =>
    parseGroupExport('{"groupName": "g", "members": [1], ' + '"persons": []}'),
  ).toThrow('Not a saved group');
  expect(() => parseGroupExport('{"groupName": "g", "members": []}')).toThrow(
    'Not a saved group',
  );
  expect(() =>
    parseGroupExport('{"groupName": "g", "members": [], ' + '"persons": [{}]}'),
  ).toThrow('Not a saved group');
  expect(() =>
    parseGroupExport(
      '{"groupName": "g", "members": [], ' +
        '"persons": [{"id": "g1", "attributes": null}]}',
    ),
  ).toThrow('Not a saved group');
  // A full database export is not a group file.
  expect(() => parseGroupExport('{"persons": {}, "groups": {}}')).toThrow(
    'Not a saved group',
  );
});

test('Group import leaves out merged persons and follows their merges', () => {
  const source = new Database();
  source.addWithAttributes('old', { id: 'profile-old', name: 'Old' });
  source.addWithAttributes('c', {
    id: 'profile-c',
    name: 'Child',
    father: 'old',
  });
  const exported = exportGroupToJsonString('g', ['c', 'old'], source);

  const db = new Database();
  db.addWithAttributes('new', { id: 'profile-new', name: 'New' });
  db.merge('old', 'new');
  const result = mergeGroupImport(parseGroupExport(exported), db);

  expect(result).toStrictEqual({
    ids: ['c', 'new'],
    excluded: [],
    added: 1,
    replaced: 0,
    kept: 1,
  });
  expect(db.get('c').father()).toBe('new');
  expect(db.size()).toBe(2);
});

test('Export and import round trip keeps the excluded members', () => {
  const { db, groupStore } = makeSourceState();
  groupStore.saveExcluded('ids', ['g2']);
  const exported = exportToJsonString(
    db,
    groupStore,
    'current',
    ['g1', 'g2'],
    ['g1'],
  );
  const groups = parseExport(exported).groups;
  expect(groups.ids.excluded).toStrictEqual(['g2']);
  expect(groups.current.excluded).toStrictEqual(['g1']);
  expect(groups.saved.excluded).toStrictEqual([]);

  const groupStore2 = new GroupStore();
  groupStore2.save('stale', ['x']);
  groupStore2.saveExcluded('stale', ['x']);
  applyImport(parseExport(exported), new Database(), groupStore2);
  expect(groupStore2.excluded('ids')).toStrictEqual(['g2']);
  expect(groupStore2.excluded('current')).toStrictEqual(['g1']);
  expect(groupStore2.excluded('saved')).toStrictEqual([]);
  expect(groupStore2.excluded('stale')).toStrictEqual([]);
});

test('Import accepts files without excluded members', () => {
  const { db } = makeSourceState();
  const oldFormat = JSON.stringify({
    ...db.toJsonObject(),
    groups: { old: ['g1'] },
    currentGroup: 'old',
  });
  const groupStore2 = new GroupStore();
  applyImport(parseExport(oldFormat), new Database(), groupStore2);
  expect(groupStore2.excluded('old')).toStrictEqual([]);
});

test('Group export and import round trip keeps the excluded members', () => {
  const exported = exportGroupToJsonString(
    'family',
    ['c', 'cousin'],
    makeFamily(),
    ['cousin'],
  );
  const parsed = parseGroupExport(exported);
  expect(parsed.excluded).toStrictEqual(['cousin']);
  const result = mergeGroupImport(parsed, new Database());
  expect(result.excluded).toStrictEqual(['cousin']);
});

test('Group import accepts files without excluded members', () => {
  const exported = JSON.parse(
    exportGroupToJsonString('family', ['c'], makeFamily()),
  );
  delete exported.excluded;
  const parsed = parseGroupExport(JSON.stringify(exported));
  expect(mergeGroupImport(parsed, new Database()).excluded).toStrictEqual([]);
});

test('Group import keeps only excluded ids that are members', () => {
  const db = new Database();
  db.addWithAttributes('old', { id: 'profile-1', name: 'Old' });
  db.addWithAttributes('new', { id: 'profile-2', name: 'New' });
  db.merge('old', 'new');
  const result = mergeGroupImport(
    parseGroupExport(
      JSON.stringify({
        groupName: 'group',
        members: ['old'],
        excluded: ['old', 'stranger'],
        persons: [],
      }),
    ),
    db,
  );
  expect(result.excluded).toStrictEqual(['new']);
});

test('parseGroupExport rejects a bad excluded list', () => {
  const file = (excluded) =>
    JSON.stringify({
      groupName: 'g',
      members: [],
      excluded,
      persons: [],
    });
  expect(() => parseGroupExport(file('a'))).toThrow('Not a saved group');
  expect(() => parseGroupExport(file([1]))).toThrow('Not a saved group');
});

test('Import accepts the older format with excluded and notes outside the groups', () => {
  const { db } = makeSourceState();
  const oldFormat = JSON.stringify({
    ...db.toJsonObject(),
    groups: { old: ['g1', 'g2'], other: ['g1'] },
    excluded: { old: ['g2'] },
    groupNotes: { old: 'old notes' },
    currentGroup: 'old',
  });
  const groupStore2 = new GroupStore();
  expect(applyImport(parseExport(oldFormat), new Database(), groupStore2)).toBe(
    'old',
  );
  expect(groupStore2.entries('old')).toStrictEqual(['g1', 'g2']);
  expect(groupStore2.excluded('old')).toStrictEqual(['g2']);
  expect(groupStore2.notes('old')).toBe('old notes');
  expect(groupStore2.excluded('other')).toStrictEqual([]);
  expect(groupStore2.notes('other')).toBe('');
});
