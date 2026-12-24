/**
 * @description The address of a link field of a form (`openCodeFormFlow.ts`), pure. It is a tool server's, and a person opens it
 * from a message of the bot's: only one that can be shown whole, and that leads where it seems to, is taken.
 */

const maxUrlLength = 2000;
/** A line break, a space or a control character: the parser drops some of them silently, and a message would show another address. */
const unsafeCharacterPattern = /[\s\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
const localHostPattern = /^(?:localhost|.+\.localhost|127\.\d+\.\d+\.\d+|\[::1\])$/;
/** How a name with letters of another alphabet is written in an address. */
const punycodeLabelPattern = /(?:^|\.)xn--/;

export interface FormLink {
  /** The address as parsed: what is shown and what opens are the same. */
  href: string;
  /** The site it leads to, with its port. */
  host: string;
  /** Letters of another alphabet in the site's name: it may look like another site's. */
  isLookalikePossible: boolean;
  /** It leads to the computer it is opened on: on a phone, to the phone itself. */
  isLocal: boolean;
  /** Telegram takes a link only to a name with a dot or an IPv4 address; one that opens nothing on a phone is text to copy. */
  isLinkable: boolean;
}

/** @description The address of a link field; `null` for one the bot does not show. */
export function readFormLink(address: string | undefined): FormLink | null {
  if (!address || address.length > maxUrlLength || unsafeCharacterPattern.test(address)) return null;
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    return null;
  }
  const isLocal = localHostPattern.test(url.hostname);
  const isAllowedProtocol = url.protocol === 'https:' || (url.protocol === 'http:' && isLocal);
  // `https://accounts.example.com@evil.test/` leads to evil.test.
  if (!isAllowedProtocol || url.username !== '' || url.password !== '' || url.href.length > maxUrlLength) return null;
  return {
    href: url.href,
    host: url.host,
    isLookalikePossible: punycodeLabelPattern.test(url.hostname),
    isLocal,
    isLinkable: !isLocal && url.hostname.includes('.') && !url.hostname.startsWith('['),
  };
}
