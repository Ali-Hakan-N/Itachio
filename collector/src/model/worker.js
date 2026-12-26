// Trains the model in a worker thread, so collecting matches never pauses and a
// training can be stopped at once when a game starts.

const { parentPort, workerData } = require('node:worker_threads');
const { train } = require('./train');
const { learnDraftWeights } = require('./weights');
const { exportModel } = require('./index');
const { roleShares } = require('./features');

const { matches, share, tags, options, patch } = workerData;
const shareMap = new Map(share);
const tagMap = new Map(tags);
const tagOf = (id) => tagMap.get(id) || 'None';
const log = (line) => parentPort.postMessage({ log: line });
const model = train(matches, { share: shareMap, tagOf }, { ...(options || {}), log });
// How much the app's hand-set terms count, measured with the settings this training chose
try {
  model.learned = learnDraftWeights({
    matches, share: shareMap, tagOf, log,
    settings: { groups: model.groups, lambdas: model.lambdas },
    exportOf: (fitted, rows) => exportModel(fitted, { ...roleShares(rows), tags: tagMap, patch, matches: rows.length, matchRows: rows }),
  });
} catch (err) {
  log(`weights: not learned (${err.message}); the app keeps what it has`);
}
parentPort.postMessage({ done: model });
