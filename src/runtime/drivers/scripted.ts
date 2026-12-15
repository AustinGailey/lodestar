/**
 * A model that follows a script. For tests and offline runs: no network, no key, no model.
 * Give it a list of turns, or a function that writes each turn from the transcript so far.
 */
import { turnDriver, type ModelDriver, type ModelTurn, type NextTurn } from '../harness.ts';

export function scriptedDriver(script: ReadonlyArray<ModelTurn | NextTurn> | NextTurn): ModelDriver {
  if (typeof script === 'function') return turnDriver(script);
  let at = 0;
  return turnDriver((transcript, session) => {
    const step = script[at++];
    if (step === undefined) throw new Error(`the script has ${script.length} turn${script.length === 1 ? '' : 's'} and the run asked for one more`);
    return typeof step === 'function' ? step(transcript, session) : step;
  });
}
