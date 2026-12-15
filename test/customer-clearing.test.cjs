const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const {test} = require('node:test');
function setup(state = {}, environment = {}) {
    let controller;
    const messages = [];
    const busy = [];
    const stages = [];
    class BusyDialog {
        attachClose(handler) { this.onClose = handler; }
        setText(text) { stages.push(text); }
        open() { busy.push(['open']); }
        close() { busy.push(['close']); this.onClose(); }
        destroy() { busy.push(['destroy']); }
    }
    const busyIndicator = {show: delay => busy.push(["show", delay]), hide: () => busy.push(["hide"])};
    const box = Object.fromEntries(['success', 'warning', 'error'].map(kind => [kind,
        (message, options) => messages.push({kind, message, options})]));
    vm.runInNewContext(fs.readFileSync('webapp/controller/View1.controller.js', 'utf8'), {
        setTimeout: callback => callback(), ...environment,
        sap: {ui: {define(deps, factory) {
            controller = factory({extend: (name, methods) => methods}, null, busyIndicator, null, null, null, null, null, box,
                ...Array(7).fill(null), BusyDialog);
        }}}
    });
    controller.getView = () => ({getModel: () => ({getProperty: key => state[key],
        setProperty: (key, value) => {state[key] = value;}})});
    controller._getSelectedCustomerId = () => '50001532';
    return {controller, messages, state, busy, stages};
}
const payload = {BillingDocument: '0090000401', Customer: '50001532', InvoiceAmount: 35935,
    Advances: [{Document: '2200000145', Amount: 20000}]};

function setupTagging(rows, status = 'S', documentNumber = '2200000220') {
    const calls = [];
    const schemes = ['Used', 'Remaining'].map((SchemeName, index) => ({
        SchemeName, AccountingDocument: String(2200000144 + index), SchemeType: 'WSP ADVANCE',
        Discount1: '5%', Discount2: '7.25%'
    }));
    const result = setup({
        '/schemeType': 'advance', '/clearingAvailable': true, '/clearingPayload': payload,
        '/schemeDetails': {SelectedSchemes: schemes, SchemeCalculations: schemes.map((scheme, index) =>
            ({...scheme, AdvanceLeftover: index * 1500}))}
    }, {fetch: async (url, options) => {
        calls.push({url, ...options});
        return {ok: true, headers: {get: () => 'token'}, json: async () => ({value: rows})};
    }});
    result.controller.getOwnerComponent = () => ({getManifestEntry: () => '/service/'});
    result.controller._postCustomerClearing = async () => ({Status: status, AdvanceDocument: documentNumber});
    return {...result, calls};
}
const activeItem = {
    AccountingDocument: '2200000220', AccountingDocumentItem: '2', PostingDate: '2026-12-14',
    CompanyCode: '3000', FiscalYear: '2026', Customer: payload.Customer, IsActiveEntity: true
};
test('successful WSP clearing tags the new advance using the remaining scheme and returned key', async () => {
    const {controller, calls, messages} = setupTagging([{...activeItem, IsActiveEntity: false}, activeItem]);
    await controller._clearCustomerAccount();
    assert.equal(calls.length, 2);
    assert.equal(decodeURIComponent(calls[0].url), "/service/schemeTagging?$filter=AccountingDocument eq '2200000220'");
    assert.equal(calls[1].method, 'PATCH');
    assert.equal(calls[1].url, "/service/schemeTagging(AccountingDocument='2200000220',AccountingDocumentItem='2',PostingDate=2026-12-14,CompanyCode='3000',FiscalYear='2026',IsActiveEntity=true)");
    assert.equal(calls[1].headers['X-CSRF-Token'], 'token');
    assert.deepEqual(JSON.parse(calls[1].body), {SchemeName: 'Remaining'});
    assert.equal(messages[0].kind, 'success');
});
test('WSP clearing tags the BalanceDocument returned for a residual', async () => {
    const response = {Status: 'S', BillingDocument: 'PBD0000118', Customer: '0050001598',
        ResidualAmount: 9048, BalanceDocument: '2200000018', ClearingDocument: '5500000004'};
    const {controller, state, calls, messages, stages} = setupTagging([{...activeItem,
        Customer: response.Customer, AccountingDocument: response.BalanceDocument, CompanyCode: '2000'}]);
    state['/clearingPayload'] = {...payload, Customer: response.Customer, BillingDocument: response.BillingDocument};
    state['/schemeDetails'].SchemeCalculations[1].AdvanceLeftover = response.ResidualAmount;
    controller._postCustomerClearing = async () => response;
    await controller._clearCustomerAccount();
    assert.match(decodeURIComponent(calls[0].url), /AccountingDocument eq '2200000018'/);
    assert.equal(calls[1].method, 'PATCH');
    assert.match(calls[1].url, /AccountingDocument='2200000018'/);
    assert.match(stages.at(-1), /Tagging advance 2200000018 to scheme Remaining/);
    assert.deepEqual(JSON.parse(calls[1].body), {SchemeName: 'Remaining'});
    assert.equal(messages[0].kind, 'success');
});
test('ambiguous or missing targets warn without repeating the clearing', async () => {
    for (const rows of [[], [activeItem, activeItem], [{...activeItem, Customer: 'other'}]]) {
        const {controller, calls, state, messages} = setupTagging(rows);
        await controller._clearCustomerAccount();
        await controller._clearCustomerAccount();
        assert.equal(state['/clearingComplete'], true);
        assert.equal(calls.length, 1);
        assert.equal(messages[0].kind, 'warning');
    }
});
test('no tagging on warnings, missing new document, NP or exhausted advances', async () => {
    for (const scenario of ['warning', 'missing', 'np', 'exhausted']) {
        const {controller, calls, state} = setupTagging([activeItem], scenario === 'warning' ? 'W' : 'S',
            scenario === 'missing' ? '' : undefined);
        if (scenario === 'np') state['/schemeType'] = 'npAdvance';
        if (scenario === 'exhausted') state['/schemeDetails'].SchemeCalculations[1].AdvanceLeftover = 0;
        await controller._clearCustomerAccount();
        assert.equal(calls.length, 0);
    }
});
test('billing automatically clears eligible advance schemes', async () => {
    for (const [type, status, step, eligible] of [
        ['advance', 'JOB_SCHEDULED', '', true],
        ['npAdvance', 'PROCESSING', 'JOB_SCHEDULED', true],
        ['regular', 'JOB_SCHEDULED', '', false],
        ['advance', 'PROCESSING', '', false],
        ['advance', 'FAILED', 'JOB_SCHEDULED', false]
    ]) {
        const {controller, messages} = setup({'/schemeType': type, '/billingTotal': 35935,
            '/schemeDetails': {SelectedSchemes: [{AccountingDocument: '2200000145', AdvAmount: -20000}]}});
        const calls = [];
        controller._postCustomerClearing = async body => {
            calls.push(JSON.parse(JSON.stringify(body)));
            return {Status: 'S'};
        };
        await controller._showSchemeBillingResult({ProcessStatus: status, CurrentStep: step,
            PreliminaryBillingDocument: '0090000401'});
        assert.deepEqual(calls, eligible ? [payload] : []);
        assert.equal(messages.length, 1);
        assert.equal(messages[0].options.title, eligible ? 'Customer account cleared' :
            status === 'FAILED' ? 'Billing failed' : 'Billing successful');
    }
});
test('clearing displays S, W and error responses with billing document; success prevents duplicate posts', async () => {
    for (const [status, kind] of [['S', 'success'], ['W', 'warning'], ['E', 'error']]) {
        const {controller, messages, state} = setup({'/clearingAvailable': true, '/clearingPayload': payload});
        let calls = 0;
        controller._postCustomerClearing = async body => {
            calls++;
            assert.equal(body, payload);
            return {Status: status, Message: 'Clearing response', BillingDocument: '0090000999'};
        };
        await controller._clearCustomerAccount();
        assert.equal(messages[0].kind, kind);
        assert.match(messages[0].message, /Clearing response.*\n\nBilling Document: 0090000999/);
        assert.equal(state['/clearing'], false);
        if (status === 'S') {
            await controller._clearCustomerAccount();
            assert.equal(calls, 1);
            assert.equal(state['/clearingComplete'], true);
        }
    }
});
test('manual retry reuses the failed automatic clearing request and stops after success', async () => {
    for (const failure of ['E', 'W', 'network']) {
        const {controller, state} = setup({'/schemeType': 'advance', '/billingTotal': 35935,
            '/schemeDetails': {SelectedSchemes: [{AccountingDocument: '2200000145', AdvAmount: 20000}]}});
        const requests = [];
        controller._postCustomerClearing = async body => {
            requests.push(body);
            if (requests.length > 1) return {Status: 'S'};
            if (failure === 'network') throw Error('Timeout');
            return {Status: failure};
        };
        await controller._showSchemeBillingResult({ProcessStatus: 'JOB_SCHEDULED',
            PreliminaryBillingDocument: payload.BillingDocument});
        assert.equal(requests.length, 1);
        await controller.onRetryClearing();
        await controller.onRetryClearing();
        assert.equal(requests.length, 2);
        assert.equal(requests[1], requests[0]);
        assert.equal(state['/clearingComplete'], true);
    }
});
test('missing PBD blocks clearing and network failures release the clearing guard', async () => {
    const {controller, messages, state} = setup({'/clearingAvailable': true,
        '/clearingPayload': {...payload, BillingDocument: ''}});
    let calls = 0;
    controller._postCustomerClearing = async () => {calls++; throw Error('Unavailable');};
    await controller._clearCustomerAccount();
    assert.equal(calls, 0);
    state['/clearingPayload'] = payload;
    await controller._clearCustomerAccount();
    assert.match(messages.at(-1).message, /Unavailable/);
    assert.equal(state['/clearing'], false);
    assert.equal(state['/clearingAvailable'], true);
});
test('clearing sends only POST with the exact payload to custom HTTP endpoint', async () => {
    const calls = [];
    const {controller} = setup({}, {fetch: async (url, options) => {
        calls.push({url, options});
        return {ok: true, headers: {get: () => 'token'}, json: async () => ({Status: 'S'})};
    }});
    await controller._postCustomerClearing(payload);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, '/sap/bc/http/sap/zhttp_schemeclearing');
    assert.equal(calls[0].options.method, 'POST');
    assert.deepEqual(JSON.parse(calls[0].options.body), payload);
});

test('scheduled billing waits eight seconds with progress and blocks retries during the wait', async () => {
    let resume, delay, requests = 0;
    const {controller, stages, busy} = setup({'/schemeType': 'advance', '/billingTotal': 35935,
        '/schemeDetails': {SelectedSchemes: [{AccountingDocument: '2200000145', AdvAmount: 20000}]}},
        {setTimeout(callback, ms) { resume = callback; delay = ms; }});
    controller._postCustomerClearing = async () => { requests++; return {Status: 'S'}; };
    const pending = controller._showSchemeBillingResult({ProcessStatus: 'JOB_SCHEDULED',
        PreliminaryBillingDocument: 'PBD0000118'});
    assert.equal(delay, 8000);
    assert.match(stages[0], /PBD generated .*PBD0000118.*Job scheduled.*Waiting 8 seconds/);
    assert.deepEqual(busy, [['open']]);
    await controller.onRetryClearing();
    assert.equal(requests, 0);
    resume();
    await pending;
    assert.equal(requests, 1);
    assert.match(stages[1], /Clearing the customer account/);
    assert.deepEqual(busy, [['open'], ['close'], ['destroy']]);
});
test('clearing shows an immediate loader until the request settles and ignores concurrent requests', async () => {
    for (const fails of [false, true]) {
        const {controller, state, busy} = setup({'/clearingAvailable': true, '/clearingPayload': payload});
        let settle;
        let calls = 0;
        controller._postCustomerClearing = () => {
            calls++;
            return new Promise((resolve, reject) => {
                settle = () => fails ? reject(Error('Unavailable')) : resolve({Status: 'S'});
            });
        };
        const pending = controller._clearCustomerAccount();
        assert.deepEqual(busy, [['open']]);
        assert.equal(state['/clearing'], true);
        await controller._clearCustomerAccount();
        assert.equal(calls, 1);
        settle();
        await pending;
        assert.deepEqual(busy, [['open'], ['close'], ['destroy']]);
        assert.equal(state['/clearing'], false);
    }
});
