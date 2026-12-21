import { BenchError } from '../errors.js';

/** An expected failure of a backup, restore or keyring step. */
export class BackupError extends BenchError {}

/** The source has no such file. */
export class NotFound extends BackupError {}
