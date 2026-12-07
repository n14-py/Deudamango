process.env.NODE_ENV = 'test';
process.env.MONGODB_URI = 'mongodb://127.0.0.1:27017/deudamango_test';
process.env.MONGODB_DB_NAME = 'deudamango_test';
process.env.ADMIN_EMAIL = 'admin@deudamango.test';
process.env.ADMIN_PASSWORD = 'clave-segura-test';
process.env.SESSION_SECRET = 'test-secret';
delete process.env.BASE_URL;
delete process.env.CLOUDINARY_CLOUD_NAME;
delete process.env.CLOUDINARY_API_KEY;
delete process.env.CLOUDINARY_API_SECRET;
delete process.env.ADMIN_RESET_PASSWORD;

const test = require('node:test');
const assert = require('node:assert/strict');
const {
    app, ready, mongoose, withDatabase, solidaritySplit, ensureAdmin, ensureConfig, ensureCollections, sessionStore,
    Beneficiary, Donation, Enrollment, Refund, FundMovement, SiteConfig
} = require('../server');

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

function jar() {
    const store = new Map();
    return {
        header() { return [...store.entries()].map(([k, v]) => `${k}=${v}`).join('; '); },
        absorb(res) {
            const list = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
            for (const cookie of list) {
                const pair = cookie.split(';')[0];
                const index = pair.indexOf('=');
                store.set(pair.slice(0, index), pair.slice(index + 1));
            }
        }
    };
}

function image(name) {
    return new File([png], name, { type: 'image/png' });
}

async function text(res) {
    return res.text();
}

test.after(async () => {
    try { await sessionStore.close(); } catch (err) { /* ya cerrado */ }
    if (mongoose.connection.readyState !== 0) await mongoose.disconnect();
});

test('separa la base y reparte el reintegro a la mitad', () => {
    assert.equal(
        withDatabase('mongodb+srv://user:p%40ss@cluster.mongodb.net/donaparaguay_db?retryWrites=true&w=majority', 'deudamango'),
        'mongodb+srv://user:p%40ss@cluster.mongodb.net/deudamango?retryWrites=true&w=majority'
    );
    assert.throws(() => withDatabase('mongodb://127.0.0.1:27017/donaparaguay_db', 'donaparaguay_db'));
    assert.deepEqual(solidaritySplit(4000), { received: 4000, share: 2000, reserve: 2000 });
    assert.deepEqual(solidaritySplit(2001), { received: 2001, share: 1000, reserve: 1001 });
});

test('fila, aportes, inscripción y reintegro', { timeout: 90000 }, async (t) => {
    await ready;
    await mongoose.connection.dropDatabase();
    await ensureCollections();
    await ensureAdmin();
    await ensureConfig();
    await SiteConfig.updateOne({ configKey: 'main_config' }, {
        communityMangoAlias: 'comunidad.mango',
        communityMangoHolder: 'Deuda Mango'
    });
    assert.equal(mongoose.connection.name, 'deudamango_test');

    const server = await new Promise((resolve) => {
        const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
    });
    t.after(async () => {
        await new Promise((resolve) => server.close(resolve));
    });
    const base = `http://127.0.0.1:${server.address().port}`;
    const cookies = jar();

    const homeEmpty = await text(await fetch(`${base}/`));
    assert.match(homeEmpty, /Todavía no hay una persona en turno/);
    assert.match(homeEmpty, /Publicar mi deuda/);
    assert.match(homeEmpty, /href="\/mi-fila"/);
    assert.match(homeEmpty, /href="\/fondo"/);
    assert.doesNotMatch(homeEmpty, /wa\.me/);

    const filaForm = await text(await fetch(`${base}/mi-fila`));
    assert.match(filaForm, /Ver en qué fila estoy/);
    const fondoVacio = await text(await fetch(`${base}/fondo`));
    assert.match(fondoVacio, /Fondo público/);
    assert.match(fondoVacio, /0 Gs/);

    const publicar = await text(await fetch(`${base}/publicar`));
    assert.match(publicar, /comunidad\.mango/);
    assert.match(publicar, /2\.000/);
    assert.match(publicar, /5\.000/);
    assert.match(publicar, /10\.000/);
    assert.match(publicar, /He leído los/);
    assert.match(publicar, /50%/);
    assert.match(publicar, /cadena solidaria/);
    assert.match(publicar, /reintegro promocional/);
    assert.match(publicar, /Compartir mensaje/);
    assert.match(publicar, /api\.whatsapp\.com\/send\?text=/);
    assert.doesNotMatch(publicar, /Compartir mensaje 2|Mensajes listos/);
    assert.doesNotMatch(publicar, /Antes de pedir un lugar/);

    async function sendRequest({ name, debt, alias, phone }) {
        const form = new FormData();
        form.set('acepto', 'si');
        form.set('displayName', name);
        form.set('debtAmount', debt);
        form.set('mangoAlias', alias);
        form.set('contactPhone', phone);
        form.set('enrollmentAmount', '2000');
        form.set('reference', image('deuda.png'));
        form.set('enrollmentProof', image('inscripcion.png'));
        return fetch(`${base}/publicar`, { method: 'POST', body: form, redirect: 'manual' });
    }

    const rejectedResponse = await sendRequest({
        name: 'Rechazo Uno', debt: '5000', alias: 'rechazo.mango', phone: '0991111111'
    });
    assert.equal(rejectedResponse.status, 302);

    const loginPage = await fetch(`${base}/admin/login`);
    cookies.absorb(loginPage);
    const login = await fetch(`${base}/admin/login`, {
        method: 'POST',
        redirect: 'manual',
        headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: cookies.header() },
        body: new URLSearchParams({ email: process.env.ADMIN_EMAIL, password: process.env.ADMIN_PASSWORD })
    });
    cookies.absorb(login);
    assert.equal(login.status, 302);

    const rejected = await Beneficiary.findOne({ mangoAlias: 'rechazo.mango' });
    const rejectPost = await fetch(`${base}/admin/solicitudes/${rejected._id}/rechazar`, {
        method: 'POST',
        redirect: 'manual',
        headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: cookies.header() },
        body: new URLSearchParams({ reason: 'La captura no se puede leer.' })
    });
    assert.equal(rejectPost.status, 302);
    assert.equal((await Beneficiary.findById(rejected._id)).status, 'rejected');
    assert.equal((await Enrollment.findOne({ beneficiaryId: rejected._id })).status, 'Rechazado');
    assert.equal((await FundMovement.aggregate([{ $group: { _id: null, total: { $sum: '$amount' } } }]))[0]?.total || 0, 0);

    const juanResponse = await sendRequest({
        name: 'Juan Pérez', debt: '6000', alias: 'juan.mango', phone: '0981999888'
    });
    assert.equal(juanResponse.status, 302);
    const visitor = jar();
    visitor.absorb(juanResponse);
    const receipt = await text(await fetch(`${base}/publicar/recibida`, { headers: { cookie: visitor.header() } }));
    assert.match(receipt, /fila número 2/);
    assert.match(receipt, /cientos de personas/);
    assert.match(receipt, /aprobamos tu solicitud/);
    assert.match(receipt, /unite al grupo/);
    assert.match(receipt, /chat\.whatsapp\.com\/BUeluNV7dwgHXd00qMSug3/);
    const hidden = await text(await fetch(`${base}/`));
    assert.doesNotMatch(hidden, /Juan Pérez/);
    assert.doesNotMatch(hidden, /0981999888/);

    const juan = await Beneficiary.findOne({ mangoAlias: 'juan.mango' });
    assert.equal(juan.status, 'pending');
    assert.equal(juan.queueNumber, 2);
    const place = await text(await fetch(`${base}/mi-fila?alias=${encodeURIComponent('Juan.Mango')}`));
    assert.match(place, /fila número 2/);
    assert.match(place, /#002/);
    assert.doesNotMatch(place, /0981999888/);
    const missing = await text(await fetch(`${base}/mi-fila?alias=nadie.mango`));
    assert.match(missing, /No encontramos una solicitud con ese alias/);
    assert.doesNotMatch(missing, /Juan/);
    const approve = await fetch(`${base}/admin/solicitudes/${juan._id}/aprobar`, {
        method: 'POST', redirect: 'manual', headers: { cookie: cookies.header() }
    });
    assert.equal(approve.status, 302);
    const juanApproved = await Beneficiary.findById(juan._id);
    assert.equal(juanApproved.status, 'active');
    assert.equal(juanApproved.queueNumber, 2);
    assert.equal(juanApproved.donationsRaised, 0);
    assert.equal((await Enrollment.findOne({ beneficiaryId: juan._id })).amount, 2000);
    assert.equal((await Enrollment.findOne({ beneficiaryId: juan._id })).status, 'Aprobado');

    const visible = await text(await fetch(`${base}/`));
    assert.match(visible, /Juan Pérez/);
    assert.match(visible, /#002/);
    assert.match(visible, /Publicar mi deuda/);
    assert.doesNotMatch(visible, /wa\.me/);
    assert.match(visible, /juan\.mango/);
    assert.match(visible, /\/referencia\//);
    assert.doesNotMatch(visible, /0981999888/);
    assert.doesNotMatch(visible, /private\/proofs/);
    const reference = await fetch(`${base}/referencia/${juan._id}`);
    assert.equal(reference.status, 200);
    assert.equal(reference.headers.get('content-type').startsWith('image/'), true);
    const proof = await Enrollment.findOne({ beneficiaryId: juan._id });
    const secret = await fetch(`${base}/admin/archivo/inscripcion/${proof._id}`, { redirect: 'manual' });
    assert.equal(secret.status, 302);
    const secretAdmin = await fetch(`${base}/admin/archivo/inscripcion/${proof._id}`, { headers: { cookie: cookies.header() }, redirect: 'manual' });
    assert.equal(secretAdmin.status, 200);
    assert.equal(secretAdmin.headers.get('content-type').startsWith('image/'), true);

    const tooSmall = new FormData();
    tooSmall.set('amount', '500');
    tooSmall.set('proof', image('poco.png'));
    const smallResponse = await fetch(`${base}/colaborar`, { method: 'POST', body: tooSmall });
    assert.equal(smallResponse.status, 400);
    assert.match(await smallResponse.text(), /1\.000/);

    const gift = new FormData();
    gift.set('amount', '1000');
    gift.set('donorLabel', 'Luchi');
    gift.set('message', 'Fuerza');
    gift.set('proof', image('aporte.png'));
    const giftResponse = await fetch(`${base}/colaborar`, { method: 'POST', body: gift, redirect: 'manual' });
    assert.equal(giftResponse.status, 302);
    assert.equal((await Beneficiary.findById(juan._id)).donationsRaised, 0);
    const pendingDonation = await Donation.findOne({ beneficiaryId: juan._id, status: 'Pendiente' });
    const confirmDonation = await fetch(`${base}/admin/donaciones/${pendingDonation._id}/revisar`, {
        method: 'POST',
        redirect: 'manual',
        headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: cookies.header() },
        body: new URLSearchParams({ status: 'Aprobado' })
    });
    assert.equal(confirmDonation.status, 302);
    assert.equal((await Beneficiary.findById(juan._id)).donationsRaised, 1000);

    const manual = new FormData();
    manual.set('beneficiaryId', String(juan._id));
    manual.set('amount', '5000');
    manual.set('donorLabel', 'Mesa');
    manual.set('status', 'Aprobado');
    manual.set('reviewNote', 'Transferencia vista en Mango');
    manual.set('proof', image('manual.png'));
    const manualResponse = await fetch(`${base}/admin/donaciones`, {
        method: 'POST', body: manual, redirect: 'manual', headers: { cookie: cookies.header() }
    });
    assert.equal(manualResponse.status, 302);
    assert.equal((await Beneficiary.findById(juan._id)).donationsRaised, 6000);

    const anaResponse = await sendRequest({
        name: 'Ana Gómez', debt: '10000', alias: 'ana.mango', phone: '0971555666'
    });
    assert.equal(anaResponse.status, 302);
    const ana = await Beneficiary.findOne({ mangoAlias: 'ana.mango' });
    const approveAna = await fetch(`${base}/admin/solicitudes/${ana._id}/aprobar`, {
        method: 'POST', redirect: 'manual', headers: { cookie: cookies.header() }
    });
    assert.equal(approveAna.status, 302);
    const anaWaiting = await Beneficiary.findById(ana._id);
    assert.equal(anaWaiting.status, 'waiting');
    assert.equal(anaWaiting.queueNumber, 3);
    assert.equal((await Beneficiary.findById(juan._id)).status, 'active');

    const cancel = await fetch(`${base}/admin/cancelaciones`, {
        method: 'POST',
        redirect: 'manual',
        headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: cookies.header() },
        body: new URLSearchParams({
            beneficiaryId: String(juan._id),
            paymentMade: '6000',
            notes: 'Deuda pagada y verificada',
            reintegroVerificado: 'si',
            reintegroRecibido: '4000'
        })
    });
    assert.equal(cancel.status, 302);
    const juanDone = await Beneficiary.findById(juan._id);
    const anaNow = await Beneficiary.findById(ana._id);
    assert.equal(juanDone.status, 'completed');
    assert.equal(anaNow.status, 'active');
    assert.equal(anaNow.donationsRaised, 0);
    assert.equal(anaNow.solidarityReceived, 2000);
    const refund = await Refund.findOne({ beneficiaryId: juan._id });
    assert.equal(refund.amountReceived, 4000);
    assert.equal(refund.solidarityShare, 2000);
    assert.equal(refund.reserveShare, 2000);
    assert.equal(String(refund.allocatedToId), String(ana._id));
    const balance = (await FundMovement.aggregate([{ $group: { _id: null, total: { $sum: '$amount' } } }]))[0].total;
    assert.equal(balance, 6000);

    const after = await text(await fetch(`${base}/`));
    assert.match(after, /Ana Gómez/);
    assert.match(after, /ana\.mango/);
    assert.doesNotMatch(after, /juan\.mango/);
    assert.doesNotMatch(after, /0981999888/);
    assert.equal((await fetch(`${base}/referencia/${juan._id}`)).status, 404);
    assert.equal((await fetch(`${base}/referencia/${ana._id}`)).status, 200);

    const history = await text(await fetch(`${base}/historial`));
    assert.match(history, /Juan/);
    assert.doesNotMatch(history, /Pérez/);
    assert.doesNotMatch(history, /juan\.mango/);
    assert.doesNotMatch(history, /0981999888/);
    assert.doesNotMatch(history, new RegExp(`/referencia/${juan._id}`));
    assert.match(history, /4\.000/);
    assert.match(history, /Reintegro confirmado/);

    const again = await fetch(`${base}/admin/reintegros`, {
        method: 'POST',
        redirect: 'manual',
        headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: cookies.header() },
        body: new URLSearchParams({ beneficiaryId: String(juan._id), reintegroRecibido: '1000', notes: 'Otro' })
    });
    assert.equal(again.status, 302);
    assert.equal(await Refund.countDocuments({ beneficiaryId: juan._id }), 1);

    const assign = await fetch(`${base}/admin/fondo/asignar`, {
        method: 'POST',
        redirect: 'manual',
        headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: cookies.header() },
        body: new URLSearchParams({ beneficiaryId: String(ana._id), amount: '1000', note: 'Ayuda extra del fondo' })
    });
    assert.equal(assign.status, 302);
    assert.equal((await Beneficiary.findById(ana._id)).solidarityReceived, 3000);
    assert.equal((await FundMovement.aggregate([{ $group: { _id: null, total: { $sum: '$amount' } } }]))[0].total, 5000);
    const fondoPublico = await text(await fetch(`${base}/fondo`));
    assert.match(fondoPublico, /5\.000 Gs/);

    const tooMuch = await fetch(`${base}/admin/fondo/donar`, {
        method: 'POST',
        redirect: 'manual',
        headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: cookies.header() },
        body: new URLSearchParams({ amount: '9000000' })
    });
    assert.equal(tooMuch.status, 302);
    assert.equal((await Beneficiary.findById(ana._id)).donationsRaised, 0);

    const donateFund = await fetch(`${base}/admin/fondo/donar`, {
        method: 'POST',
        redirect: 'manual',
        headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: cookies.header() },
        body: new URLSearchParams({ amount: '1500' })
    });
    assert.equal(donateFund.status, 302);
    const anaAfterFund = await Beneficiary.findById(ana._id);
    assert.equal(anaAfterFund.donationsRaised, 1500);
    assert.equal(anaAfterFund.solidarityReceived, 3000);
    assert.equal((await FundMovement.aggregate([{ $group: { _id: null, total: { $sum: '$amount' } } }]))[0].total, 3500);
    const fundGift = await Donation.findOne({ beneficiaryId: ana._id, donorLabel: 'Donación del Fondo de inscripciones de Deuda Mango' });
    assert.equal(fundGift.amount, 1500);
    assert.equal(fundGift.status, 'Aprobado');
    const homeFund = await text(await fetch(`${base}/`));
    assert.match(homeFund, /Donación del Fondo de inscripciones de Deuda Mango/);
    const fondoDespues = await text(await fetch(`${base}/fondo`));
    assert.match(fondoDespues, /3\.500 Gs/);
    const panelFund = await text(await fetch(`${base}/admin/dashboard`, { headers: { cookie: cookies.header() } }));
    assert.match(panelFund, /Donar del fondo público/);
    assert.match(panelFund, /Total de deudas/);
    assert.match(panelFund, /16\.000 Gs/);

    const edit = await fetch(`${base}/admin/beneficiarios/${ana._id}`, {
        method: 'POST',
        redirect: 'manual',
        headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: cookies.header() },
        body: new URLSearchParams({
            displayName: 'Ana Gómez',
            debtAmount: '8000',
            mangoAlias: 'ana.mango',
            contactPhone: '0971555666',
            adminNotes: 'Meta corregida',
            referenceImagePublic: '1'
        })
    });
    assert.equal(edit.status, 302);
    assert.equal((await Beneficiary.findById(ana._id)).debtAmount, 8000);

    const panel = await text(await fetch(`${base}/admin/estadisticas`, { headers: { cookie: cookies.header() } }));
    assert.match(panel, /Aportes confirmados/);
    const checks = await text(await fetch(`${base}/admin/comprobantes?estado=todos`, { headers: { cookie: cookies.header() } }));
    assert.match(checks, /Inscripción/);
    assert.match(checks, /Ana Gómez/);
});
