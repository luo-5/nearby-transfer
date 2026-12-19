const fs = require('fs');
const path = require('path');

const WINDOWS_RESERVED_BASENAME = /^(?:CON|PRN|AUX|NUL|COM(?:[1-9]|[¹²³])|LPT(?:[1-9]|[¹²³]))$/i;

function safeFilename(fileName) {
  const baseName = path.basename(String(fileName || 'file'));
  const safe = baseName
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, '_')
    .trim()
    .replace(/[. ]+$/g, '');

  if (!safe) {
    return 'file';
  }

  const windowsBasename = safe.split('.', 1)[0].replace(/[. ]+$/g, '');
  return WINDOWS_RESERVED_BASENAME.test(windowsBasename) ? `_${safe}` : safe;
}

function ensureSafeDirectory(directory) {
  if (typeof directory !== 'string' || !directory.trim()) {
    throw new Error('Invalid directory');
  }

  if (!path.isAbsolute(directory)) {
    throw new Error('Directory must be absolute');
  }

  const absolute = path.resolve(directory);
  let entry;
  try {
    entry = fs.lstatSync(absolute);
  } catch (error) {
    if (error && error.code !== 'ENOENT') {
      throw error;
    }
    fs.mkdirSync(absolute, { recursive: true });
    entry = fs.lstatSync(absolute);
  }

  if (!entry.isDirectory()) {
    throw new Error('Directory path must point to a directory');
  }
  if (entry.isSymbolicLink()) {
    throw new Error('Directory path must not be a symbolic link');
  }

  const real = fs.realpathSync.native(absolute);
  if (!samePath(real, absolute)) {
    throw new Error('Directory path must resolve to itself');
  }

  return absolute;
}

function pathOccupied(targetPath) {
  try {
    fs.lstatSync(targetPath);
    return true;
  } catch (err) {
    if (err && err.code === 'ENOENT') return false;
    return true;
  }
}

function uniqueDestinationPath(directory, fileName) {
  const parsed = path.parse(safeFilename(fileName));
  let candidate = path.join(directory, parsed.base);
  let index = 1;

  while (pathOccupied(candidate)) {
    if (index > 10000) {
      throw new Error('Unable to allocate unique destination filename');
    }
    const suffix = ` (${index})`;
    candidate = path.join(directory, `${parsed.name}${suffix}${parsed.ext}`);
    index += 1;
  }

  return candidate;
}

function samePath(left, right) {
  if (process.platform === 'win32') {
    return path.resolve(left).toLowerCase() === path.resolve(right).toLowerCase();
  }
  return path.resolve(left) === path.resolve(right);
}

function walkDirectory(dirPath, filesList = [], visited = new Set()) {
  let realDir = dirPath;
  try {
    realDir = fs.realpathSync(dirPath);
  } catch (_) {}
  if (visited.has(realDir)) return filesList;
  visited.add(realDir);

  try {
    const files = fs.readdirSync(dirPath);
    for (const file of files) {
      const fullPath = path.join(dirPath, file);
      let stat;
      try {
        stat = fs.lstatSync(fullPath);
      } catch (_) {
        continue;
      }
      if (stat.isSymbolicLink()) {
        continue;
      }
      if (stat.isDirectory()) {
        walkDirectory(fullPath, filesList, visited);
      } else if (stat.isFile()) {
        filesList.push({ path: fullPath, size: stat.size, name: path.basename(fullPath) });
      }
    }
  } catch (_) {}
  return filesList;
}

async function walkDirectoryAsync(dirPath, { maxFiles = 20000, maxDepth = 32, onSkip } = {}, state = { filesList: [], visited: new Set(), depth: 0 }) {
  if (state.depth > maxDepth || state.filesList.length >= maxFiles) return state.filesList;
  let realDir = dirPath;
  try {
    realDir = await fs.promises.realpath(dirPath);
  } catch (_) {
    return state.filesList;
  }
  if (state.visited.has(realDir)) return state.filesList;
  state.visited.add(realDir);

  let entries;
  try {
    entries = await fs.promises.readdir(dirPath);
  } catch (_) {
    return state.filesList;
  }

  for (const file of entries) {
    if (state.filesList.length >= maxFiles) break;
    const fullPath = path.join(dirPath, file);
    let stat;
    try {
      stat = await fs.promises.lstat(fullPath);
    } catch (_) {
      if (typeof onSkip === 'function') onSkip(fullPath, 'unreadable');
      continue;
    }
    if (stat.isSymbolicLink()) {
      if (typeof onSkip === 'function') onSkip(fullPath, 'symlink');
      continue;
    }
    if (stat.isDirectory()) {
      await walkDirectoryAsync(fullPath, { maxFiles, maxDepth, onSkip }, {
        filesList: state.filesList,
        visited: state.visited,
        depth: state.depth + 1
      });
    } else if (stat.isFile()) {
      state.filesList.push({ path: fullPath, size: stat.size, name: path.basename(fullPath) });
    }
  }
  return state.filesList;
}

module.exports = {
  safeFilename,
  ensureSafeDirectory,
  uniqueDestinationPath,
  samePath,
  walkDirectory,
  walkDirectoryAsync
};