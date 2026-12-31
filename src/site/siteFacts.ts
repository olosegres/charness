/**
 * The facts every page of the site is built from: its name and address, the menu, the groups of the guides and the limits of the
 * layout. One place each, so a renamed product or a moved site is one edit.
 */

export const productName = 'Charness';
/**
 * With a trailing slash: canonical addresses, Open Graph and the sitemap are absolute. The domain is a custom one of GitHub Pages
 * (its setting, and `docs/CNAME` for the branch source); the old project address redirects there.
 */
export const siteBaseUrl = 'https://charness.app/';
export const repositoryUrl = 'https://github.com/olosegres/charness';
export const npmPackageName = 'charness';
export const npmPackageUrl = `https://www.npmjs.com/package/${npmPackageName}`;
const contactEmail = 'charnesshub@gmail.com';
export const heroPicturePath = 'images/hero-v2.png';

/** The site's visit counter, as the pages in `docs/` carry it. */
export const visitCounterScript = '<script data-goatcounter="https://charness.goatcounter.com/count" async src="//gc.zgo.at/count.v5.js" crossorigin="anonymous" integrity="sha384-atnOLvQb9t+jTSipvd75X2yginT4PjVbqDdlJAmxMm+wYElFmeR6EmLP5bYeoRVQ"></script>';

export type SiteSection = 'Guides' | 'Changelog';

/** A link of the menu or the footer; a `path` is inside the site (made relative to the page), a `url` is outside it. */
export type SiteLink = { label: string; path: string } | { label: string; url: string };

export const menuLinks: readonly SiteLink[] = [
  { label: 'Home', path: 'index.html' },
  { label: 'Guides', path: 'guides/' },
  { label: 'Changelog', path: 'changelog/' },
  { label: 'Setup', url: `${repositoryUrl}/blob/main/SETUP.md` },
  { label: 'Commands', url: `${repositoryUrl}/blob/main/docs/commands.md` },
  { label: 'Licensing', path: 'commercial/index.html' },
  { label: 'License', url: `${repositoryUrl}/blob/main/LICENSE` },
  { label: 'GitHub', url: repositoryUrl },
  { label: 'npm', url: npmPackageUrl },
];

export const footerLinks: readonly SiteLink[] = [
  ...menuLinks,
  { label: 'Refunds', path: 'commercial/refunds.html' },
  { label: 'Privacy', path: 'commercial/privacy.html' },
  { label: 'Contact', url: `mailto:${contactEmail}` },
];

/** The two lines the home page's «Links» list gets. */
export const homeSectionLinks = [
  { label: 'Guides', path: 'guides/', note: 'one task each, step by step' },
  { label: 'Changelog', path: 'changelog/', note: 'what changed in every version' },
] as const;

/** The groups of the Guides list, by the reader's problem, in the order shown; an empty one is not shown. */
export const guideGroups = [
  'Start here',
  'From your phone',
  'Many projects at once',
  'On a schedule',
  'Limits and accounts',
  'Long conversations',
  'Helpers and workers',
  'Working with others',
  'Running the bot',
] as const;

/** With more guides than this the names of the groups stand on top as links. */
export const longestGuideListWithoutGroupLinks = 15;
/** A group of a version page with more entries than this shows headlines; a tap opens the text. */
export const longestOpenEntryGroup = 10;
/** A version with no summary shows up to this many headlines in the list, or one fewer and «and N more». */
export const longestHeadlineList = 4;
/** A headline of an old entry, which has no bold sentence, is cut to this many characters in the list. */
export const longestOldHeadline = 200;
/** A command with its argument (`/bind .`) up to this length never breaks across lines, nor does one word of a longer command. */
export const longestUnbrokenCode = 24;

/** A build stopped by what the repository itself holds; `message` names the file (and the line, where there is one). */
export class SiteError extends Error {}
