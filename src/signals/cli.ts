/**
 * `lodestar signal`: record privacy-safe product counts on the bus and read them back
 * (docs/signals.md). A product's scheduled job or CI step calls `signal record`; the report and
 * the intake read what it wrote. Nothing printed here repeats a refused name, key or value.
 */
import { readFileSync } from 'node:fs';
import { fetchBus } from '../bus/bus.ts';
import { requireAgent } from '../bus/agents.ts';
import { CONFIG_FILE } from '../autonomy/policy.ts';
import { loadSignalsConfig } from './config.ts';
import { DEFAULT_MAX_VALUE, MAX_BATCH, MAX_DECIMALS, MAX_VALUE_CEILING, SIGNAL_KEYS, UNITS, assessSignals, parseBatch, parseSignal, parseValueText, readSignals, recentSignals, recordSignals, signalLine, withUnit, SignalRefused, type Signal } from './signals.ts';

type Flags = Record<string, string | boolean | undefined>;

export const SIGNALS_HELP = `Signals (privacy-safe product counts: names declared in ${CONFIG_FILE}, values on the bus; docs/signals.md)
  signal record --name N --period P --value V [--unit U]
                                   Record one count. N must be declared under \`signals:\`; P is a day (YYYY-MM-DD),
                                   an ISO week (YYYY-Www) or a month (YYYY-MM); V is a plain number from 0 to the
                                   signal's limit (${DEFAULT_MAX_VALUE} unless \`max_value\` is declared, never above ${MAX_VALUE_CEILING}),
                                   at most ${MAX_DECIMALS} decimals, none above ${DEFAULT_MAX_VALUE}
  signal record --file FILE        A JSON array of at most ${MAX_BATCH} { name, period, value, unit? } records (FILE "-" reads stdin).
                                   All are recorded or none. Recording a name and period again corrects it
  signal list [--json] [--since DAYS]   Each declared signal's latest value, change and flags, and QUIET when its job
                                   has stopped recording. --json adds the records of the last DAYS days
                                   (default 30): the read path for intake
                                   Units: ${UNITS.join(', ')}. Counts only: never a record about a person`;

const RECORD_FLAGS = ['name', 'period', 'value', 'unit', 'file'];
const LIST_FLAGS = ['json', 'since'];
/** Flags the main parser knows but this command does not take would otherwise be dropped silently. */
const onlyFlags = (flags: Flags, allowed: string[]) => Object.entries(flags).every(([k, v]) => v === undefined || allowed.includes(k));

function fromFlags(flags: Flags): Signal {
  const text = (k: string) => (typeof flags[k] === 'string' ? (flags[k] as string) : undefined);
  if (text('name') === undefined || text('period') === undefined || text('value') === undefined) throw new Error('signal record needs --name, --period and --value (or --file)');
  const value = parseValueText(text('value')!);
  if (value === null) throw new SignalRefused([`value must be a plain number, 0 or more, in decimal digits with at most ${MAX_DECIMALS} decimal places (no sign, exponent, hex or text), and no longer than a count needs`]);
  const parsed = parseSignal({ name: text('name'), period: text('period'), value, ...(text('unit') !== undefined ? { unit: text('unit') } : {}) });
  if ('problems' in parsed) throw new SignalRefused(parsed.problems);
  return parsed.signal;
}

export function signalCommand(repo: string, sub: string | undefined, positionals: string[], flags: Flags): void {
  switch (sub) {
    case 'record': {
      if (positionals.length || !onlyFlags(flags, RECORD_FLAGS)) {
        throw new SignalRefused([`signal record takes only --name, --period, --value and --unit, or --file: a signal has no other field (${SIGNAL_KEYS.join(', ')})`]);
      }
      const agent = requireAgent(repo);
      const config = loadSignalsConfig(repo);
      const file = flags.file;
      if (file !== undefined && RECORD_FLAGS.some((k) => k !== 'file' && flags[k] !== undefined)) throw new Error('signal record takes --file or the --name, --period, --value flags, not both');
      let signals: Signal[];
      if (typeof file === 'string') {
        let text: string;
        try {
          text = readFileSync(file === '-' ? 0 : file, 'utf8');
        } catch {
          throw new Error('signal record could not read the --file batch');
        }
        signals = parseBatch(text);
      } else {
        signals = [fromFlags(flags)];
      }
      const { records, warnings } = recordSignals(repo, agent, signals, config);
      for (const r of records) console.log(`${r.name}: ${withUnit(r.value, r.unit)} for ${r.period}`);
      for (const w of warnings) console.log(`warning logged: ${w.title}`);
      return void console.log(`${records.length} signal(s) on the bus`);
    }

    case 'list': {
      if (positionals.length || !onlyFlags(flags, LIST_FLAGS)) throw new Error('signal list takes only --json and --since DAYS');
      const since = flags.since === undefined ? 30 : typeof flags.since === 'string' && /^\d{1,4}$/.test(flags.since) ? Number(flags.since) : NaN;
      if (!(since >= 1 && since <= 3660)) throw new Error('--since takes a whole number of days between 1 and 3660');
      const config = loadSignalsConfig(repo);
      const { records, skipped } = readSignals(fetchBus(repo));
      const latest = assessSignals(records, config, Date.now());
      if (skipped) console.error(`warning: ${skipped} malformed signal record(s) on the bus skipped`);
      if (flags.json) {
        return void console.log(JSON.stringify({ declared: [...config.keys()].sort(), latest, records: recentSignals(records, config, Date.now(), since), skipped }, null, 2));
      }
      if (!config.size) return void console.log(`No signals are declared. Add a \`signals:\` key to ${CONFIG_FILE} (docs/signals.md).`);
      if (!latest.length) return void console.log(`${config.size} signal(s) declared, none recorded yet.`);
      for (const v of latest) console.log(signalLine(v));
      const silent = [...config.keys()].filter((n) => !latest.some((v) => v.name === n)).sort();
      if (silent.length) console.log(`not recorded yet: ${silent.join(', ')}`);
      return;
    }

    default:
      throw new Error('signal subcommands: record, list');
  }
}
