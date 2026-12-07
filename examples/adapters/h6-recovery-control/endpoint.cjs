const fs = require('node:fs');
const path = require('node:path');
function recordAccepted(endpoint, key) {
    const accepted = path.join(endpoint, `${key}.json`);
    try {
        const fd = fs.openSync(accepted, 'wx', 0o600);
        fs.writeFileSync(fd, JSON.stringify({ key, accepted: true }));
        fs.fsyncSync(fd);
        fs.closeSync(fd);
        fs.appendFileSync(path.join(endpoint, 'effects.log'), `${key}\n`);
    }
    catch (error) {
        if (error.code !== 'EEXIST')
            throw error;
    }
}

module.exports = { recordAccepted };
