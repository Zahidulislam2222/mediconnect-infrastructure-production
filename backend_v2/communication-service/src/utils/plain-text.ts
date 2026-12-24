/**
 * A model answer as plain text: the clients show it as text, so nothing in it may be markup or a way to another site.
 * HTML tags go, a link becomes its text, and an address stays only when the approved information contains exactly it.
 */
const TAG = /<\/?[a-z!][^<>]*>/gi;
/** [text](address), ![text](address), [text][reference] and the line "[reference]: address". */
const LINK = /!?\[([^[\]]*)\]\(\s*<?([^\s()<>]*(?:\([^\s()]*\)[^\s()<>]*)*)>?(?:\s+["'][^"']*["'])?\s*\)/g;
const REFERENCE_LINE = /^[ \t]*\[[^\]]+\]:[ \t]*\S+[^\n]*$/gm;
const REFERENCE_LINK = /!?\[([^[\]]+)\]\[[^[\]]*\]/g;
const DOMAIN = '(?:[a-z0-9][a-z0-9-]{0,62}\\.){1,8}';
/** An address in running text: with a scheme, an e-mail address, "www.", or a name with a common ending. */
const ADDRESS = new RegExp(`(?:\\b[a-z][a-z0-9+.-]{1,20}:\\/\\/[^\\s<>"']+|\\b(?:javascript|data|vbscript|mailto|tel):[^\\s<>"']+|(?<![\\w.+-])[\\w.+-]{1,64}@${DOMAIN}[a-z]{2,}|\\bwww\\.[^\\s<>"']+|(?<![\\w.-])${DOMAIN}(?:com|net|org|info|biz|io|co|app|dev|xyz|site|online|shop|link|click|top|ru|cn|eu|de|fr|es|uk|us|ly|me|gg)(?![\\w.-]*[\\w-])(?:[/?#][^\\s<>"']*)?)`, 'gi');
const withoutEnd = (address: string) => address.replace(/[.,;:!?)\]]+$/, '');

export function toPlainText(answer: string, approved: string): string {
    const allowed = new Set((approved.match(ADDRESS) ?? []).map(withoutEnd));
    let text = answer.replace(/<((?:https?:\/\/|mailto:)[^\s<>]+)>/gi, '$1');
    // A tag inside a tag ("<scr<script>ipt>") leaves another one behind.
    for (let before = ''; before !== text;) { before = text; text = text.replace(TAG, ''); }
    text = text.replace(LINK, (_match, label: string, address: string) => allowed.has(address) && label !== address ? `${label} (${address})` : label)
        .replace(REFERENCE_LINE, '').replace(REFERENCE_LINK, '$1')
        .replace(ADDRESS, match => { const address = withoutEnd(match); return allowed.has(address) ? match : match.slice(address.length); });
    return text === answer ? answer : text.replace(/[ \t]{2,}/g, ' ').replace(/ +([.,;:!?])(?=\s|$)/g, '$1').replace(/[ \t]+$/gm, '').trim();
}
