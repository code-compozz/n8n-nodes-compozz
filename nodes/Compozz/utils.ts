import type { IDataObject, IHttpRequestOptions, INode } from 'n8n-workflow';
import { NodeApiError, NodeOperationError } from 'n8n-workflow';

// Token cache to avoid re-authenticating for each item
interface TokenCache {
	token: string;
	expiresAt: number;
}

const REFRESH_TOKEN_INTERVAL = 5 * 60 * 1000; // 5 minutes
const tokenCache = new Map<string, TokenCache>();

interface HttpRequestHelper {
	httpRequest(options: IHttpRequestOptions): Promise<IDataObject>;
}

/**
 * Get access token with caching
 * Works with both IExecuteFunctions and IWebhookFunctions
 */
export async function getAccessToken(
	node: INode,
	helpers: HttpRequestHelper,
	baseUrl: string,
	credentials: IDataObject,
	useCache: boolean = true,
	useNodeApiError: boolean = false,
): Promise<string> {
	const cacheKey = `${credentials.username}@${baseUrl}`;

	// Return cached token if still valid (with 1 minute buffer)
	if (useCache) {
		const cached = tokenCache.get(cacheKey);
		if (cached && cached.expiresAt > Date.now() + 60000) {
			return cached.token;
		}
	}

	// Fetch new token
	const options: IHttpRequestOptions = {
		method: 'POST',
		url: `${baseUrl}/auth/login`,
		headers: {
			'Content-Type': 'application/json',
			Accept: 'application/json',
		},
		body: {
			username: credentials.username,
			password: credentials.password,
		},
		json: true,
	};

	const response = await helpers.httpRequest(options);

	if (!response.access_token) {
		if (useNodeApiError) {
			throw new NodeApiError(node, {
				message: 'Failed to obtain access token from Compozz API',
			});
		} else {
			throw new NodeOperationError(node, 'Failed to obtain access token from Compozz API');
		}
	}

	const accessToken = response.access_token as string;

	// Cache token for 5 minutes (assuming 1 hour expiry)
	if (useCache) {
		tokenCache.set(cacheKey, {
			token: accessToken,
			expiresAt: Date.now() + REFRESH_TOKEN_INTERVAL,
		});
	}

	return accessToken;
}

// How long the ID of an accepted call is remembered: twice the 5 minutes during
// which Compozz accepts its signature
const EVENT_ID_MEMORY = 10 * 60 * 1000;

/**
 * Remembers the ID of a signed call in the static data of the node, and tells
 * whether it was new: a call already received is a replay. Forgotten IDs are
 * purged at each call.
 */
export function rememberEventId(staticData: IDataObject, eventId: string, now: number): boolean {
	const seen = (staticData.seenEventIds as Record<string, number> | undefined) ?? {};
	for (const [id, expiresAt] of Object.entries(seen)) {
		if (expiresAt <= now) {
			delete seen[id];
		}
	}
	if (seen[eventId] !== undefined) {
		staticData.seenEventIds = seen;
		return false;
	}
	seen[eventId] = now + EVENT_ID_MEMORY;
	staticData.seenEventIds = seen;
	return true;
}
