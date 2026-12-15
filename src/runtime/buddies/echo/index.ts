/** The example Buddy: one manifest, one stub skill. A template for real Buddies. */
import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { parseBuddyManifest, parseSkillManifest, type BuddyManifest } from '../../manifest.ts';
import { defineSkill, type Skill } from '../../skills.ts';

const read = (file: string) => readFileSync(new URL(file, import.meta.url), 'utf8');

export const echoSkill: Skill = defineSkill(
  parseSkillManifest(read('./echo.skill.yaml'), 'echo.skill.yaml'),
  { text: z.string().max(2000) },
  ({ text }) => text,
);

export function loadEchoBuddy(): { buddy: BuddyManifest; skills: Skill[] } {
  return { buddy: parseBuddyManifest(read('./buddy.yaml'), 'buddies/echo/buddy.yaml'), skills: [echoSkill] };
}
