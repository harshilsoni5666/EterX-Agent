const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// A receipt is evidence of an attempted update, never permission to run an
// installer at startup. Keep it outside the replaceable application package.
function readUpdateInstallAttempt(filePath) {
  let attempt;
  try {
    attempt = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  if (attempt?.schemaVersion !== 1 ||
    !['pending', 'succeeded', 'incomplete'].includes(attempt.status) ||
    !['id', 'fromVersion', 'targetVersion', 'installLocation', 'attemptedAt'].every(key => typeof attempt[key] === 'string' && attempt[key].length > 0)) {
    throw new Error('The last update installation receipt is invalid.');
  }
  return attempt;
}

function writeUpdateInstallAttempt(filePath, attempt) {
  const temporary = `${filePath}.tmp-${crypto.randomUUID()}`;
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  try {
    const descriptor = fs.openSync(temporary, 'wx', 0o600);
    try {
      fs.writeFileSync(descriptor, JSON.stringify(attempt), 'utf8');
      fs.fsyncSync(descriptor);
    } finally {
      fs.closeSync(descriptor);
    }
    // Replace atomically, keeping the previous receipt if writing fails.
    fs.renameSync(temporary, filePath);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

function describeIncompleteInstall(attempt, currentVersion, installLog) {
  const prefix = `The update to EterX ${attempt.targetVersion} did not finish. You are still running ${currentVersion}.`;
  if (process.platform === 'win32') {
    try {
      const report = JSON.parse(fs.readFileSync(`${installLog}.result`, 'utf8'));
      if (report.id === attempt.id) {
        switch (report.result) {
          case 'busy':
          case 'replace-failed':
            return `${prefix} Windows could not replace the old application files. Close other EterX windows and retry. If this continues, restart Windows before updating.`;
          case 'cancelled':
            return `${prefix} Windows setup was cancelled. Retry when you are ready to approve installation.`;
          case 'launch-failed':
            return `${prefix} Windows could not start the installer. Check your installation permissions and retry.`;
        }
      }
    } catch { /* Older helpers and interrupted installations have no report. */ }
  }
  return `${prefix} Retry the update when ready.`;
}

module.exports = { readUpdateInstallAttempt, writeUpdateInstallAttempt, describeIncompleteInstall };
