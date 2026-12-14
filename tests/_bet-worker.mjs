// Worker de concurrencia: abre SU PROPIA conexión SQLite al mismo archivo y
// dispara apuestas. Es la única forma de tener concurrencia real: en un solo
// hilo node:sqlite es síncrono y los requests se turnan solos.
import { parentPort, workerData } from 'node:worker_threads';
import { openDatabase } from '../src/db.mjs';
import { createLedger, WalletError } from '../src/ledger.mjs';

const { dbPath, playerId, amountCents, count, tag } = workerData;

const db = openDatabase(dbPath);
const ledger = createLedger(db);

let ok = 0;
let rejected = 0;
let errors = 0;
const messages = [];

for (let i = 0; i < count; i++) {
  try {
    ledger.bet({
      transactionId: `${tag}-${i}`,
      playerId,
      roundId: `${tag}-round-${i}`,
      game: 'vs20fruitsw',
      amountCents,
    });
    ok++;
  } catch (err) {
    if (err instanceof WalletError && err.code === 'INSUFFICIENT_FUNDS') {
      rejected++;
    } else {
      errors++;
      messages.push(`${tag}[${i}]: ${err.code || 'ERR'} ${err.message}`);
    }
  }
}

db.close();
parentPort.postMessage({ ok, rejected, errors, messages });
