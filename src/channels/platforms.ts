/**
 * What each platform allows: handle rules, bio and name lengths, image sizes, where to sign up,
 * and the short list of steps only a person can do. The new-channel kit (kit.ts) is built on it.
 *
 * Limits were checked on 2026-12-14 against public size and character-limit guides. Platforms
 * change them without notice: treat every number here as a starting point and confirm it on the
 * sign-up screen. A handle that passes `validateHandle` is well formed, not available.
 */
import { PLATFORMS, type Platform, type PlatformSpec } from './types.ts';

export const SPECS_CHECKED_ON = '2026-12-14';

const ACCOUNT = 'Create the account with the shared business email, not a personal one, and save the password in the team password manager.';
const TWO_FACTOR = 'Turn on two-factor authentication and store the backup codes with the password.';
const tell = (handle = '<handle>') => `Tell Lodestar: \`lodestar channels set <id> --status ready --handle ${handle}\`.`;
const ENV = 'Put the credentials in your secret store and give Lodestar only the environment variable names (the adapter\'s `token_env`, `url_env`, `secret_env`), never the values.';

export const PLATFORM_SPECS: Record<Platform, PlatformSpec> = {
  x: {
    platform: 'x',
    label: 'X',
    signupUrl: 'https://x.com/i/flow/signup',
    handle: { min: 4, max: 15, pattern: /^[A-Za-z0-9_]+$/, rule: '4 to 15 characters: letters, digits and underscores only.' },
    bioMax: 160,
    displayNameMax: 50,
    assets: [
      { name: 'Profile image', size: '400 x 400 px', note: 'shown as a circle: keep the mark centered' },
      { name: 'Header image', size: '1500 x 500 px', note: 'the profile image covers the lower left; keep text away from the edges' },
    ],
    humanSteps: [
      ACCOUNT,
      TWO_FACTOR,
      'Claim the handle, then upload the profile image and header and paste the bio.',
      `In the X developer portal, create a project and app with read and write access and generate its keys. ${ENV}`,
      tell(),
    ],
    cadencePerWeek: 5,
  },
  linkedin: {
    platform: 'linkedin',
    label: 'LinkedIn',
    signupUrl: 'https://www.linkedin.com/company/setup/new/',
    handle: { min: 3, max: 100, pattern: /^(?=.*[A-Za-z])[A-Za-z0-9]+(-[A-Za-z0-9]+)*$/, rule: '3 to 100 characters for the page address: letters, digits and single hyphens, with at least one letter.' },
    bioMax: 120,
    displayNameMax: 100,
    assets: [
      { name: 'Logo', size: '400 x 400 px', note: 'square' },
      { name: 'Cover image', size: '1128 x 191 px', note: 'very wide: one short line of text at most' },
    ],
    humanSteps: [
      'From your own LinkedIn profile, create a company page (a page needs a real person as admin). Use the business email as the page contact.',
      'Turn on two-factor authentication on your profile and add a second page admin so the page is never locked to one person.',
      'Set the page address, upload the logo and cover, and paste the tagline (the bio draft) and the About text.',
      `Create an app in the LinkedIn developer portal, link it to the page and authorize it to post for the organization. ${ENV}`,
      tell(),
    ],
    cadencePerWeek: 3,
  },
  instagram: {
    platform: 'instagram',
    label: 'Instagram',
    signupUrl: 'https://www.instagram.com/accounts/emailsignup/',
    handle: { min: 3, max: 30, pattern: /^(?!\.)(?!.*\.\.)[A-Za-z0-9._]+(?<!\.)$/, rule: '3 to 30 characters: letters, digits, underscores and periods; no period at the start or end, and no two periods in a row.' },
    bioMax: 150,
    displayNameMax: 30,
    assets: [
      { name: 'Profile image', size: '320 x 320 px', note: 'shown as a circle at small sizes: use the mark, not the wordmark' },
      { name: 'Story highlight covers', size: '1080 x 1920 px', note: 'optional; the center circle is what shows' },
    ],
    humanSteps: [
      ACCOUNT,
      TWO_FACTOR,
      'Claim the handle, switch to a professional (business) account, then upload the profile image and paste the bio and link.',
      `Link the account to a Facebook Page or a Meta developer app and authorize it for content publishing. ${ENV}`,
      tell(),
    ],
    cadencePerWeek: 4,
  },
  facebook: {
    platform: 'facebook',
    label: 'Facebook',
    signupUrl: 'https://www.facebook.com/pages/create',
    handle: { min: 5, max: 50, pattern: /^(?!\.)(?!.*\.\.)[A-Za-z0-9.]+(?<!\.)$/, rule: '5 to 50 characters for the Page username: letters, digits and periods only.' },
    bioMax: 101,
    displayNameMax: 50,
    assets: [
      { name: 'Profile image', size: '320 x 320 px', note: 'shown as a circle' },
      { name: 'Cover photo', size: '851 x 315 px', note: 'phones crop the sides: keep the subject in the middle' },
    ],
    humanSteps: [
      'From your own Facebook profile, create a Page (a Page needs a real person as admin) and add the business email as its contact.',
      'Turn on two-factor authentication on your profile and give a second person full Page access.',
      'Set the Page username (a new Page may have to wait before it can claim one), upload the profile image and cover, and paste the intro.',
      `Create a Meta developer app and authorize it for the Page. ${ENV}`,
      tell(),
    ],
    cadencePerWeek: 3,
  },
  tiktok: {
    platform: 'tiktok',
    label: 'TikTok',
    signupUrl: 'https://www.tiktok.com/signup',
    handle: { min: 2, max: 24, pattern: /^(?=.*[A-Za-z_.])[A-Za-z0-9_.]+(?<!\.)$/, rule: '2 to 24 characters: letters, digits, underscores and periods; not digits only, and no period at the end.' },
    bioMax: 80,
    displayNameMax: 30,
    assets: [
      { name: 'Profile image', size: '200 x 200 px', note: 'shown as a circle; a short profile video is optional' },
    ],
    humanSteps: [
      ACCOUNT,
      TWO_FACTOR,
      'Claim the handle (it can only be changed once every 30 days), switch to a Business account, then upload the profile image and paste the bio.',
      `If posts should be published through the API, register an app at TikTok for Developers and authorize it for the account. ${ENV}`,
      tell(),
    ],
    cadencePerWeek: 4,
  },
  youtube: {
    platform: 'youtube',
    label: 'YouTube',
    signupUrl: 'https://www.youtube.com/create_channel',
    handle: { min: 3, max: 30, pattern: /^[A-Za-z0-9][A-Za-z0-9_.-]*[A-Za-z0-9]$/, rule: '3 to 30 characters: letters, digits, underscores, hyphens and periods, starting and ending with a letter or digit.' },
    bioMax: 5000,
    displayNameMax: 50,
    assets: [
      { name: 'Channel picture', size: '800 x 800 px', note: 'shown as a circle' },
      { name: 'Banner image', size: '2560 x 1440 px', note: 'at least 2048 x 1152; only the middle 1546 x 423 shows on every device' },
      { name: 'Video watermark', size: '150 x 150 px', note: 'optional' },
    ],
    humanSteps: [
      'Create a Google account with the shared business email (or a Brand Account you own), then create the channel from it.',
      TWO_FACTOR,
      'Claim the handle, upload the channel picture and banner, and paste the description.',
      `In Google Cloud, create a project with the YouTube Data API and authorize it for the channel. ${ENV}`,
      tell(),
    ],
    cadencePerWeek: 1,
  },
  threads: {
    platform: 'threads',
    label: 'Threads',
    signupUrl: 'https://www.threads.com/',
    handle: { min: 3, max: 30, pattern: /^(?!\.)(?!.*\.\.)[A-Za-z0-9._]+(?<!\.)$/, rule: '3 to 30 characters, the same as Instagram: letters, digits, underscores and periods; no period at the start or end, and no two periods in a row.' },
    bioMax: 150,
    displayNameMax: 30,
    assets: [
      { name: 'Profile image', size: '320 x 320 px', note: 'shown as a circle; reuse the Instagram one' },
    ],
    humanSteps: [
      'Sign in to Threads with the project\'s Instagram account, so both carry the same handle. No Instagram account yet? Create that first with the shared business email.',
      TWO_FACTOR,
      'Check the handle, upload the profile image and paste the bio and link.',
      `Create a Meta developer app with the Threads API and authorize it for the account. ${ENV}`,
      tell(),
    ],
    cadencePerWeek: 5,
  },
  bluesky: {
    platform: 'bluesky',
    label: 'Bluesky',
    signupUrl: 'https://bsky.app/',
    handle: { min: 3, max: 18, pattern: /^[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?$/, rule: '3 to 18 characters before .bsky.social: letters, digits and hyphens, no hyphen at the start or end. Your own domain can replace it later.' },
    bioMax: 256,
    displayNameMax: 64,
    assets: [
      { name: 'Profile image', size: '400 x 400 px', note: 'shown as a circle' },
      { name: 'Banner image', size: '1500 x 500 px' },
    ],
    humanSteps: [
      ACCOUNT,
      'Turn on email two-factor confirmation in Settings, Privacy and security.',
      'Claim the handle (or set your own domain as the handle), upload the profile image and banner, and paste the bio.',
      `Create an app password in Settings (never share the main password). ${ENV}`,
      tell(),
    ],
    cadencePerWeek: 5,
  },
  reddit: {
    platform: 'reddit',
    label: 'Reddit',
    signupUrl: 'https://www.reddit.com/register/',
    handle: { min: 3, max: 20, pattern: /^[A-Za-z0-9_-]+$/, rule: '3 to 20 characters: letters, digits, underscores and hyphens. A username cannot be changed later.' },
    bioMax: 200,
    displayNameMax: 30,
    assets: [
      { name: 'Avatar', size: '256 x 256 px' },
      { name: 'Profile banner', size: '1920 x 384 px', note: 'the center shows on phones' },
    ],
    humanSteps: [
      ACCOUNT,
      TWO_FACTOR,
      'Choose the username with care (it is permanent), upload the avatar and banner, and paste the profile description.',
      'Read the rules of each community you plan to post in: most limit self-promotion and some ban brand accounts.',
      `Create a script app under the account's app preferences. ${ENV}`,
      tell(),
    ],
    cadencePerWeek: 2,
  },
  discord: {
    platform: 'discord',
    label: 'Discord',
    signupUrl: 'https://discord.com/register',
    handle: null,
    bioMax: 120,
    displayNameMax: 100,
    assets: [
      { name: 'Server icon', size: '512 x 512 px', note: 'shown as a circle' },
      { name: 'Invite background', size: '1920 x 1080 px', note: 'optional; needs server boosts' },
    ],
    humanSteps: [
      ACCOUNT,
      TWO_FACTOR,
      'Create the server, upload the icon, paste the description, and make one invite link that never expires.',
      `In the Discord developer portal, create a bot (or a channel webhook) and invite it to the server with only the permissions it needs. ${ENV}`,
      tell('<server name>'),
    ],
    cadencePerWeek: 3,
  },
  newsletter: {
    platform: 'newsletter',
    label: 'Newsletter',
    handle: null,
    bioMax: null,
    displayNameMax: null,
    assets: [
      { name: 'Logo', size: '600 x 600 px', note: 'square, also used as the sender picture' },
      { name: 'Email header', size: '1200 x 400 px', note: 'most email clients show it about 600 px wide' },
    ],
    humanSteps: [
      'Pick the newsletter service and create the account with the shared business email. Turn on two-factor authentication.',
      'Set the sender name and address, and verify the sending domain (the service lists the DNS records to add).',
      'Upload the logo and header, paste the description, and check the sign-up form and the unsubscribe link work.',
      `Create an API key for the service. ${ENV}`,
      tell('<publication name>'),
    ],
    cadencePerWeek: 1,
  },
  other: {
    platform: 'other',
    label: 'Other',
    handle: null,
    bioMax: null,
    displayNameMax: null,
    assets: [
      { name: 'Profile image', size: '400 x 400 px', note: 'square; check the platform\'s own size' },
      { name: 'Banner or cover', size: '1500 x 500 px', note: 'check the platform\'s own size' },
    ],
    humanSteps: [
      ACCOUNT,
      TWO_FACTOR,
      'Claim the handle, upload the profile image and banner, and paste the bio. Check the platform\'s own limits first.',
      `If the platform has an API, create an app or key for it. ${ENV}`,
      tell(),
    ],
    cadencePerWeek: 3,
  },
};

export function specFor(platform: Platform): PlatformSpec {
  const spec = PLATFORM_SPECS[platform];
  if (!spec) throw new Error(`unknown platform "${platform}": use one of ${PLATFORMS.join(', ')}`);
  return spec;
}

/**
 * Is this handle well formed for the platform? Null when fine, otherwise the reason in plain words.
 * A leading @ is ignored. This says nothing about availability: only the sign-up screen knows that.
 */
export function validateHandle(platform: Platform, handle: string): string | null {
  const spec = specFor(platform);
  let h = handle.trim().replace(/^@/, '');
  if (platform === 'bluesky') h = h.replace(/\.bsky\.social$/i, '');
  if (!h) return 'the handle is empty';
  if (!spec.handle) {
    if (h.length > 100) return `${spec.label}: a name is at most 100 characters here, this one is ${h.length}`;
    return /[\r\n\t]/.test(h) ? `${spec.label}: the name must be a single line` : null;
  }
  const { min, max, pattern, rule } = spec.handle;
  if (h.length < min) return `${spec.label}: "${h}" is too short (${h.length}). ${rule}`;
  if (h.length > max) return `${spec.label}: "${h}" is too long (${h.length}). ${rule}`;
  if (!pattern.test(h)) return `${spec.label}: "${h}" is not allowed. ${rule}`;
  return null;
}
