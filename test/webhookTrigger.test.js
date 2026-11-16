// Tests of the Compozz Webhook Trigger, run on the compiled node (npm test builds it first).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { CompozzWebhookTrigger } = require('../dist/nodes/Compozz/CompozzWebhookTrigger.node.js');
const { EventIdMemory } = require('../dist/nodes/Compozz/utils.js');

const TEN_MINUTES = 10 * 60 * 1000;

test('a new event ID is accepted once by a node', () => {
	const memory = new EventIdMemory();

	assert.equal(memory.remember('wf-1/node-1', 'event-1', 0), true);
	assert.equal(memory.remember('wf-1/node-1', 'event-1', 1000), false);
});

test('the same event ID is accepted by another node: one record event goes to every matching webhook', () => {
	const memory = new EventIdMemory();

	assert.equal(memory.remember('wf-1/node-1', 'event-1', 0), true);
	assert.equal(memory.remember('wf-2/node-1', 'event-1', 0), true);
	assert.equal(memory.remember('wf-1/node-2', 'event-1', 0), true);
});

test('an event ID is forgotten after 10 minutes', () => {
	const memory = new EventIdMemory();

	memory.remember('wf-1/node-1', 'event-1', 0);

	assert.equal(memory.remember('wf-1/node-1', 'event-1', TEN_MINUTES - 1), false);
	assert.equal(memory.remember('wf-1/node-1', 'event-1', TEN_MINUTES), true);
});

// A fake n8n context for a call signed with the version 2, accepted by Compozz
function signedCallContext({ workflowId, eventId, staticDataReads }) {
	const body = { lines: [{ recordKey: 'r1' }], user: 'user@example.com' };
	return {
		getRequestObject: () => ({
			headers: {
				'x-compozz-signature': 'v1',
				'x-compozz-signature-v2': 'v2',
				'x-compozz-tenant': 't1',
				'x-compozz-event-id': eventId,
				'x-compozz-timestamp': new Date().toISOString(),
				'x-compozz-source': 'object-action',
				'x-compozz-action-key': 'a1',
			},
			body,
			rawBody: Buffer.from(JSON.stringify(body)),
		}),
		getCredentials: async () => ({ baseUrl: 'https://compozz.test', username: `user-${workflowId}`, password: 'p' }),
		helpers: {
			httpRequest: async (options) =>
				options.url.endsWith('/auth/login') ? { access_token: 'token' } : JSON.stringify({ valid: true }),
		},
		getNode: () => ({ id: 'node-1', name: 'Compozz Webhook', type: 'n8n-nodes-compozz.compozzWebhookTrigger', typeVersion: 1, position: [0, 0], parameters: {} }),
		getWorkflow: () => ({ id: workflowId, name: 'Workflow', active: true }),
		getNodeParameter: () => 't1',
		getWorkflowStaticData: () => {
			staticDataReads.push('node');
			return {};
		},
	};
}

// n8n saves the static data of a workflow before sending its response: written by
// the trigger, they made it close the response of « Respond to Webhook » empty.
test('the trigger refuses a replayed call without touching the static data of the workflow', async () => {
	const trigger = new CompozzWebhookTrigger();
	const staticDataReads = [];
	const context = signedCallContext({ workflowId: 'wf-replay', eventId: 'event-replay', staticDataReads });

	const result = await trigger.webhook.call(context);

	assert.equal(result.workflowData[0][0].json.user, 'user@example.com');
	assert.equal(result.workflowData[0][0].json._headers.eventId, 'event-replay');
	await assert.rejects(trigger.webhook.call(context), {
		name: 'NodeApiError',
		message: 'Webhook call already received (replayed call)',
		httpCode: '409',
	});
	assert.deepEqual(staticDataReads, []);
});

test('the trigger tells why it refuses a call with an invalid signature', async () => {
	const trigger = new CompozzWebhookTrigger();
	const context = signedCallContext({ workflowId: 'wf-invalid', eventId: 'event-invalid', staticDataReads: [] });
	context.helpers.httpRequest = async (options) =>
		options.url.endsWith('/auth/login') ? { access_token: 'token' } : JSON.stringify({ valid: false, reason: 'signature' });

	await assert.rejects(trigger.webhook.call(context), {
		name: 'NodeApiError',
		message: 'Invalid webhook signature',
		httpCode: '401',
	});
});

// Existing triggers have no « Respond » parameter: its default keeps them answering
// through « Respond to Webhook », as before the option.
test('the trigger answers through « Respond to Webhook » by default, or with the last node', () => {
	const { description } = new CompozzWebhookTrigger();
	const respond = description.properties.find((property) => property.name === 'responseMode');

	assert.equal(respond.default, 'responseNode');
	assert.deepEqual(respond.options.map((option) => option.value), ['responseNode', 'lastNode']);
	assert.equal(description.webhooks[0].responseMode, '={{$parameter["responseMode"]}}');
	// The last node answers with the JSON of its first item: an object, whose
	// `message` Compozz shows after a button or an action
	assert.equal(description.webhooks[0].responseData, 'firstEntryJson');
});
