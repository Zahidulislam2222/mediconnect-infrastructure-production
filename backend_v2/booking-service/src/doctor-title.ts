/** "Dr. Mehz" whether or not the stored name already carries a title; "your doctor" when there is no name. */
export function doctorTitle(name: unknown): string {
    const bare = String(name ?? '').trim().replace(/^(?:doctor\s+|dr\.?\s+|dr\.(?=\S))/i, '').trim();
    return bare ? `Dr. ${bare}` : 'your doctor';
}
