// Implements a database that loads and stores itself to files in the
// Origin Private File System. The profile database, a cache of what
// was fetched from Geni, is in a file named 'GeniDatabase'. What the
// user has entered, the groups and the current group of the tab that
// saved last, is in a separate file named 'GeniGroups', so that the
// cache can be cleared, replaced or damaged without losing it.
//
// Each file has a version number that is incremented on each save of
// it. Several tabs may use the files at the same time. Each tab
// remembers the versions it last loaded or saved; if a stored version
// is higher when the tab saves, another tab has saved in between, and
// the stored data is merged into the tab's before the file is written.
// Both files are read and written under one lock. The groups are
// written first, so that a failure between the two writes leaves
// the user's groups saved and at worst an older cache, which can be
// fetched again.
import { Database } from './database.js';
import { GroupStore, mergeGroups, readStoredGroups } from './groups.js';

export { DatabaseFile };

// The files, with the name each is moved to by replace, replacing an
// earlier file of that name, in case its contents are still wanted.
const databaseFileNames = {
  name: 'GeniDatabase',
  replacedName: 'GeniDatabase.old',
};
const groupsFileNames = {
  name: 'GeniGroups',
  replacedName: 'GeniGroups.old',
};
// The key under which older versions kept the current group in
// localStorage.
const legacyCurrentGroupKey = 'currentSet';
const lockName = 'acac-database';

// The browser's file system and lock manager, used unless others are
// passed to DatabaseFile (for tests).
const browserEnvironment = {
  directory: () => navigator.storage.getDirectory(),
  locks: typeof navigator === 'undefined' ? undefined : navigator.locks,
};

// The version is the first key in the file, so that it can be found
// without reading the whole file. Files from older versions have none.
async function readVersion(fileHandle) {
  const blob = await fileHandle.getFile();
  const head = await blob.slice(0, 100).text();
  const match = /^\{\s*"version":\s*(\d+)/.exec(head);
  return match ? Number(match[1]) : 0;
}

// The version, groups and current group in the text of a groups file.
// Throws if the text is not a groups file, so that the groups are kept
// rather than overwritten.
function parseGroupsFile(text) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error('The groups file is not valid JSON: ' + error.message);
  }
  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    typeof parsed.groups !== 'object' ||
    parsed.groups === null
  ) {
    throw new Error('The groups file has no groups');
  }
  return {
    version: parsed.version ?? 0,
    groups: parsed.groups,
    currentGroup:
      typeof parsed.currentGroup === 'string' ? parsed.currentGroup : undefined,
  };
}

class DatabaseFile {
  #environment;
  #legacyStorage;
  #groupStore = new GroupStore();
  // The versions of the files that the tab's data is based on.
  #loadedVersion = 0;
  #loadedGroupsVersion = 0;
  // The groups as of the last load or save, which the groups in the
  // file are compared with when merging.
  #baseGroups = {};
  // The current group found by load, or undefined.
  #storedCurrentGroup;

  // legacyStorage (normally localStorage) holds the groups and current
  // group of older versions. The groups are moved into the groups file
  // the first time it is loaded without one; legacyStorage is only read.
  constructor(legacyStorage, environment = browserEnvironment) {
    this.#environment = environment;
    this.#legacyStorage = legacyStorage;
  }

  // The groups, kept in their own file.
  get groupStore() {
    return this.#groupStore;
  }

  // The current group of the tab that saved the groups file last, as
  // found by load, for a new tab to start with. Taken from an older
  // database file or from legacyStorage if the groups file has none.
  // Undefined if none has one.
  get storedCurrentGroup() {
    return this.#storedCurrentGroup;
  }

  // Load the database and the groups from the files. Returns true if
  // the groups were taken from an older database file or from the older
  // storage, in which case they should be saved.
  async load(db) {
    // Read under the lock: a file read while another tab saves it
    // fails with NotReadableError.
    const { databaseText, groupsText } = await this.#withLock(async () => ({
      databaseText: await this.#readText(databaseFileNames),
      groupsText: await this.#readText(groupsFileNames),
    }));
    let parsed;
    if (databaseText) {
      try {
        parsed = JSON.parse(databaseText);
        db.fromJsonObject(parsed);
        this.#loadedVersion = parsed.version ?? 0;
        console.log('Database loaded, version', this.#loadedVersion);
      } catch (error) {
        console.log('Database load failed, error = ', error);
        parsed = undefined;
      }
    } else {
      console.log('No database found');
    }
    if (groupsText) {
      // Unlike the database, which can be fetched again, the groups are
      // not replaced if they cannot be read: the error stops the page,
      // and "Load from file" can restore a backup.
      const stored = parseGroupsFile(groupsText);
      this.#groupStore.replaceAll(stored.groups);
      this.#baseGroups = this.#groupStore.toObject();
      this.#loadedGroupsVersion = stored.version;
      this.#storedCurrentGroup = stored.currentGroup;
      console.log('Groups loaded, version', stored.version);
      return false;
    }
    if (parsed && 'groups' in parsed) {
      // A database file from before the groups had a file of their own.
      // The base is these groups, not empty, so that a tab loading the
      // same file merges with this one rather than doubling the groups.
      this.#groupStore.replaceAll(parsed.groups);
      this.#baseGroups = this.#groupStore.toObject();
      this.#storedCurrentGroup =
        typeof parsed.currentGroup === 'string'
          ? parsed.currentGroup
          : undefined;
      console.log('Groups taken from the database file');
      return true;
    }
    // No groups in the files: take them from the older storage. The base
    // stays empty, so that all of them count as added by this tab.
    this.#storedCurrentGroup =
      this.#legacyStorage.getItem(legacyCurrentGroupKey) ?? undefined;
    this.#baseGroups = {};
    const oldGroups = readStoredGroups(this.#legacyStorage);
    this.#groupStore.replaceAll(oldGroups);
    return Object.keys(oldGroups).length > 0;
  }

  // Save the database and the groups, merging in what other tabs saved
  // since this tab loaded or saved, and currentGroup, the tab's current
  // group, unless it is undefined. Returns the new version of the
  // database file, whether anything was merged into the database or
  // groups, the names of the groups whose notes were changed in both
  // tabs, and how many persons the merge added to the database.
  async save(db, currentGroup) {
    const startTime = performance.now();
    const result = await this.#withLock(() =>
      this.#saveLocked(db, currentGroup),
    );
    console.log(
      'Database saved in',
      Math.round(performance.now() - startTime),
      'ms, version',
      result.version,
    );
    return result;
  }

  async #saveLocked(db, currentGroup) {
    const databaseHandle = await this.#getFileHandle(databaseFileNames, true);
    const groupsHandle = await this.#getFileHandle(groupsFileNames, true);
    const storedVersion = await readVersion(databaseHandle);
    const storedGroupsVersion = await readVersion(groupsHandle);
    let merged = false;
    let conflicts = [];
    let added = 0;
    if (storedVersion > this.#loadedVersion) {
      const stored = await this.#parseStoredDatabase(databaseHandle);
      if (stored) {
        added = db.mergeFrom(stored).added;
        merged = true;
      }
    }
    if (storedGroupsVersion > this.#loadedGroupsVersion) {
      // After the database, so that ids merged into others are known.
      const stored = parseGroupsFile(
        await (await groupsHandle.getFile()).text(),
      );
      const groups = mergeGroups(
        this.#baseGroups,
        this.#groupStore.toObject(),
        stored.groups,
        (id) => db.currentId(id),
      );
      this.#groupStore.replaceAll(groups.groups);
      conflicts = groups.conflicts;
      merged = true;
    }
    // The groups are written first, so that they are saved even if
    // writing the database fails.
    await this.#writeGroups(
      groupsHandle,
      currentGroup,
      Math.max(storedGroupsVersion, this.#loadedGroupsVersion) + 1,
    );
    const version = Math.max(storedVersion, this.#loadedVersion) + 1;
    await this.#writeDatabase(databaseHandle, db, version);
    return { version, merged, conflicts, added };
  }

  // Replace the files with the database and the groups, without reading
  // or merging what is stored: for loading a backup, which must work
  // also when the stored files cannot be read. The old files are moved
  // to their replacedName, or deleted if they cannot be moved. The new
  // files get a higher version than the old ones, when that can be
  // read, and than this tab has seen, so that other tabs merge them
  // rather than save over them. A backup that has only one of the two
  // parts replaces only that file: pass false for the other part, and
  // its file is left alone. Returns the new version of the database
  // file, or undefined if it was not replaced.
  async replace(db, currentGroup, { database = true, groups = true } = {}) {
    return this.#withLock(async () => {
      const directory = await this.#environment.directory();
      const storedVersion = database
        ? await this.#moveAside(directory, databaseFileNames, 'database')
        : 0;
      const storedGroupsVersion = groups
        ? await this.#moveAside(directory, groupsFileNames, 'groups')
        : 0;
      if (groups) {
        await this.#writeGroups(
          await this.#getFileHandle(groupsFileNames, true),
          currentGroup,
          Math.max(storedGroupsVersion, this.#loadedGroupsVersion) + 1,
        );
      }
      if (!database) {
        return undefined;
      }
      const version = Math.max(storedVersion, this.#loadedVersion) + 1;
      await this.#writeDatabase(
        await this.#getFileHandle(databaseFileNames, true),
        db,
        version,
      );
      console.log('Database replaced, version', version);
      return version;
    });
  }

  // Move a file to its replacedName, or delete it if that fails. Does
  // nothing if there is no such file. Returns the version it had, or 0
  // if it did not exist or its version could not be read.
  async #moveAside(directory, { name, replacedName }, description) {
    const fileHandle = await this.#getFileHandle({ name }, false);
    if (!fileHandle) {
      return 0;
    }
    let storedVersion = 0;
    try {
      storedVersion = await readVersion(fileHandle);
    } catch (error) {
      console.log(
        'Could not read the version of the replaced ' + description + ' file',
        error,
      );
    }
    try {
      await directory.removeEntry(replacedName);
    } catch (error) {
      if (error.name !== 'NotFoundError') {
        console.log('Could not remove', replacedName, error);
      }
    }
    try {
      await fileHandle.move(replacedName);
      console.log('Moved the old file to', replacedName);
    } catch (error) {
      console.log('Could not move the old file, deleting it', error);
      await directory.removeEntry(name);
    }
    return storedVersion;
  }

  // Write the database to its file as the given version, and make that
  // the version this tab is based on.
  async #writeDatabase(fileHandle, db, version) {
    const writable = await fileHandle.createWritable();
    await writable.write(
      JSON.stringify({ version, ...db.toJsonObject() }, null, 2),
    );
    await writable.close();
    this.#loadedVersion = version;
  }

  // Write the groups and the current group to their file as the given
  // version, and make that the version this tab is based on.
  async #writeGroups(fileHandle, currentGroup, version) {
    const groups = this.#groupStore.toObject();
    const writable = await fileHandle.createWritable();
    await writable.write(
      JSON.stringify({ version, groups, currentGroup }, null, 2),
    );
    await writable.close();
    this.#loadedGroupsVersion = version;
    this.#baseGroups = groups;
  }

  // The database stored in the file, or undefined if its contents are
  // not a database, in which case it is overwritten. An error reading
  // the file is thrown, so that the save is abandoned and the file is
  // kept.
  async #parseStoredDatabase(fileHandle) {
    const text = await (await fileHandle.getFile()).text();
    try {
      const stored = new Database();
      stored.fromJsonObject(JSON.parse(text));
      return stored;
    } catch (error) {
      console.log('Stored database unreadable, overwriting. Error = ', error);
      return undefined;
    }
  }

  // The text of a file, or undefined if it does not exist.
  async #readText(names) {
    const fileHandle = await this.#getFileHandle(names, false);
    return fileHandle ? (await fileHandle.getFile()).text() : undefined;
  }

  // Returns undefined if the file doesn't exist and create is false.
  async #getFileHandle({ name }, create) {
    const directory = await this.#environment.directory();
    try {
      return await directory.getFileHandle(name, { create });
    } catch (err) {
      if (err.name === 'NotFoundError') {
        return undefined;
      }
      throw err;
    }
  }

  // Run the function while no other tab is reading or saving the files.
  // Without the Web Locks API, tabs are not kept apart.
  #withLock(callback) {
    const locks = this.#environment.locks;
    return locks ? locks.request(lockName, callback) : callback();
  }
}
