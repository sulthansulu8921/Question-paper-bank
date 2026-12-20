import api from '@/api/axios';

function normalizeNextUrl(rawNext: string): string {
    try {
        const origin = typeof window !== 'undefined' ? window.location.origin : 'http://localhost';
        const parsed = new URL(rawNext, origin);
        const cleanPath = parsed.pathname.startsWith('/api')
            ? parsed.pathname.replace(/^\/api(?=\/|$)/, '')
            : parsed.pathname;
        return `${cleanPath || '/'}${parsed.search}`;
    } catch {
        return rawNext;
    }
}

/**
 * Fetches all pages from a DRF-paginated API endpoint and deduplicates items by `id`
 * so admin tables never silently drop questions once totals exceed `page_size`.
 */
export async function fetchAllPaginated<T = any>(initialUrl: string): Promise<T[]> {
    let nextUrl: string | null = initialUrl;
    const allItems: T[] = [];
    const seenIds = new Set<string | number>();
    const visitedUrls = new Set<string>();

    while (nextUrl) {
        if (visitedUrls.has(nextUrl)) {
            break;
        }
        visitedUrls.add(nextUrl);

        const res: any = await api.get(nextUrl);
        const data = res?.data;
        const pageItems: T[] = Array.isArray(data) ? data : (data?.results ?? []);

        for (const item of pageItems) {
            const itemId = (item as any)?.id;
            if (itemId !== undefined && itemId !== null) {
                if (seenIds.has(itemId)) continue;
                seenIds.add(itemId);
            }
            allItems.push(item);
        }

        const rawNext = data?.next;
        nextUrl = typeof rawNext === 'string' && rawNext.trim() ? normalizeNextUrl(rawNext) : null;
    }

    return allItems;
}
