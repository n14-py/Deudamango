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
const fs = require('fs');
const path = require('path');
const {
    app, ready, mongoose, withDatabase, solidaritySplit, shuffle, shuffleSeeded, ensureAdmin, ensureConfig, ensureCollections, sessionStore,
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

test('separa la base, reparte el reintegro y desordena la lista', () => {
    assert.equal(
        withDatabase('mongodb+srv://user:p%40ss@cluster.mongodb.net/donaparaguay_db?retryWrites=true&w=majority', 'deudamango'),
        'mongodb+srv://user:p%40ss@cluster.mongodb.net/deudamango?retryWrites=true&w=majority'
    );
    assert.throws(() => withDatabase('mongodb://127.0.0.1:27017/donaparaguay_db', 'donaparaguay_db'));
    assert.deepEqual(solidaritySplit(4000), { received: 4000, share: 2000, reserve: 2000 });
    assert.deepEqual(solidaritySplit(2001), { received: 2001, share: 1000, reserve: 1001 });
    const input = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12];
    const once = shuffle(input);
    assert.deepEqual(input, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    assert.equal(once.length, input.length);
    assert.deepEqual([...once].sort((a, b) => a - b), input);
    let moved = false;
    for (let n = 0; n < 6; n += 1) {
        if (shuffle(input).join(',') !== input.join(',')) moved = true;
    }
    assert.equal(moved, true);
    const seeded = shuffleSeeded(input, 42);
    assert.deepEqual(seeded, shuffleSeeded(input.slice(), 42));
    assert.deepEqual([...seeded].sort((a, b) => a - b), input);
});

test('marketplace, aportes, inscripción y reintegro', { timeout: 90000 }, async (t) => {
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
    assert.match(homeEmpty, /Una mano puede cambiarlo todo/);
    assert.match(homeEmpty, /Todavía no hay deudas publicadas/);
    assert.match(homeEmpty, /más de 300/);
    assert.match(homeEmpty, /elegir libremente/);
    assert.doesNotMatch(homeEmpty, /Total que deben/);
    assert.doesNotMatch(homeEmpty, /update-banner/);
    assert.doesNotMatch(homeEmpty, /nada que ver con Mango/);
    assert.doesNotMatch(homeEmpty, /cédula/);
    assert.doesNotMatch(homeEmpty, /no aceptamos nuevos deudores/);
    assert.doesNotMatch(homeEmpty, /href="\/fondo"/);
    assert.doesNotMatch(homeEmpty, /href="\/mi-fila"/);
    assert.doesNotMatch(homeEmpty, /persona en turno/);
    assert.doesNotMatch(homeEmpty, /wa\.me/);

    const fila = await fetch(`${base}/mi-fila?alias=juan.mango`, { redirect: 'manual' });
    assert.equal(fila.status, 302);
    assert.match(fila.headers.get('location'), /q=juan\.mango/);

    const fondoVacio = await text(await fetch(`${base}/fondo`));
    assert.match(fondoVacio, /ya no se muestra/);
    assert.doesNotMatch(fondoVacio, /\d+\.\d{3}\s*Gs/);

    const publicar = await text(await fetch(`${base}/publicar`));
    assert.match(publicar, /temporalmente suspendidos/);
    assert.match(publicar, /nueva etapa/);
    assert.doesNotMatch(publicar, /Compartir mensaje/);
    assert.doesNotMatch(publicar, /enrollmentAmount|enrollmentProof/);
    const closedPost = await fetch(`${base}/publicar`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ displayName: 'Nadie Nuevo', debtAmount: '9000', mangoAlias: 'nadie.nuevo' })
    });
    assert.equal(closedPost.status, 403);
    assert.equal(await Beneficiary.countDocuments({ mangoAlias: 'nadie.nuevo' }), 0);

    const condiciones = await text(await fetch(`${base}/condiciones`));
    assert.match(condiciones, /nada que ver con Mango/);
    assert.match(condiciones, /cédula/);
    const privacidad = await text(await fetch(`${base}/privacidad`));
    assert.match(privacidad, /No pedimos cédula/);
    const transparencia = await text(await fetch(`${base}/transparencia`));
    assert.match(transparencia, /entidad financiera/);
    assert.match(transparencia, /cédula/);
    assert.match(transparencia, /nada que ver con Mango/);
    const como = await text(await fetch(`${base}/como-funciona`));
    assert.match(como, /Encontrar una deuda/);
    assert.match(como, /pendiente de verificación/);

    async function seedPerson({ name, debt, alias, phone, queueNumber }) {
        const refDir = path.join(__dirname, '..', 'private', 'referencias');
        const proofDir = path.join(__dirname, '..', 'private', 'proofs');
        fs.mkdirSync(refDir, { recursive: true });
        fs.mkdirSync(proofDir, { recursive: true });
        const stamp = `${Date.now()}-${alias.replace(/[^\w.]+/g, '')}`;
        const reference = path.join(refDir, `${stamp}.png`);
        const proof = path.join(proofDir, `${stamp}.png`);
        fs.writeFileSync(reference, png);
        fs.writeFileSync(proof, png);
        const person = await Beneficiary.create({
            displayName: name,
            debtAmount: Number(debt),
            mangoAlias: alias,
            contactPhone: phone,
            referenceImageUrl: reference,
            referenceImagePublic: true,
            status: 'pending',
            queueNumber
        });
        await Enrollment.create({
            beneficiaryId: person._id,
            amount: 2000,
            proofImageUrl: proof,
            status: 'Pendiente'
        });
        return person;
    }

    const rejected = await seedPerson({
        name: 'Rechazo Uno', debt: '5000', alias: 'rechazo.mango', phone: '0991111111', queueNumber: 1
    });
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

    const rejectPost = await fetch(`${base}/admin/solicitudes/${rejected._id}/rechazar`, {
        method: 'POST',
        redirect: 'manual',
        headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: cookies.header() },
        body: new URLSearchParams({ reason: 'La captura no se puede leer.' })
    });
    assert.equal(rejectPost.status, 302);
    assert.equal((await Beneficiary.findById(rejected._id)).status, 'rejected');
    assert.equal((await Beneficiary.findById(rejected._id)).listed, false);
    assert.equal((await Enrollment.findOne({ beneficiaryId: rejected._id })).status, 'Rechazado');
    assert.equal((await FundMovement.aggregate([{ $group: { _id: null, total: { $sum: '$amount' } } }]))[0]?.total || 0, 0);
    const hiddenRejected = await text(await fetch(`${base}/`));
    assert.doesNotMatch(hiddenRejected, /Rechazo Uno/);
    assert.equal((await fetch(`${base}/deuda/${rejected._id}`)).status, 404);

    const juan = await seedPerson({
        name: 'Juan Pérez', debt: '6000', alias: 'juan.mango', phone: '0981999888', queueNumber: 2
    });
    const visiblePending = await text(await fetch(`${base}/`));
    assert.match(visiblePending, /Juan Pérez/);
    assert.match(visiblePending, /juan\.mango/);
    assert.match(visiblePending, /\/juanmango/);
    assert.match(visiblePending, /Ver publicación/);
    assert.match(visiblePending, /6\.000 Gs/);
    assert.doesNotMatch(visiblePending, /0981999888/);
    assert.doesNotMatch(visiblePending, /Rechazo Uno/);

    const byAlias = await text(await fetch(`${base}/?q=${encodeURIComponent('Juan.Mango')}`));
    assert.match(byAlias, /Juan Pérez/);
    assert.match(byAlias, /juan\.mango/);
    const missing = await text(await fetch(`${base}/?q=nadie.mango`));
    assert.match(missing, /No hay deudas con ese alias/);
    assert.doesNotMatch(missing, /juan\.mango/);

    const debt = await text(await fetch(`${base}/deuda/${juan._id}`));
    assert.match(debt, /Copiar enlace/);
    assert.match(debt, /WhatsApp/);
    assert.match(debt, new RegExp(`/deuda/${juan._id}`));
    assert.match(debt, /\/juanmango/);
    assert.match(debt, /Estoy%20compartiendo%20esta%20publicaci%C3%B3n%20de%20DeudaMango/);
    assert.match(debt, /property="og:url"/);
    assert.match(debt, /juan\.mango/);
    assert.match(debt, /wa\.me/);
    assert.doesNotMatch(debt, /nada que ver con Mango/);
    assert.doesNotMatch(debt, /0981999888/);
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
    const smallResponse = await fetch(`${base}/deuda/${juan._id}/aportar`, { method: 'POST', body: tooSmall });
    assert.equal(smallResponse.status, 400);
    assert.match(await smallResponse.text(), /1\.000/);

    const gift = new FormData();
    gift.set('amount', '1000');
    gift.set('donorLabel', 'Luchi');
    gift.set('message', 'Fuerza');
    gift.set('proof', image('aporte.png'));
    const giftResponse = await fetch(`${base}/deuda/${juan._id}/aportar`, { method: 'POST', body: gift, redirect: 'manual' });
    assert.equal(giftResponse.status, 302);
    assert.equal((await Beneficiary.findById(juan._id)).donationsRaised, 0);
    const repeated = new FormData();
    repeated.set('amount', '2000');
    repeated.set('proof', image('otra.png'));
    const repeatedResponse = await fetch(`${base}/deuda/${juan._id}/aportar`, { method: 'POST', body: repeated });
    assert.equal(repeatedResponse.status, 400);
    assert.match(await repeatedResponse.text(), /ya fue enviado/);
    assert.equal(await Donation.countDocuments({ beneficiaryId: juan._id }), 1);
    const pendingDonation = await Donation.findOne({ beneficiaryId: juan._id, status: 'Pendiente' });
    const confirmDonation = await fetch(`${base}/admin/donaciones/${pendingDonation._id}/revisar`, {
        method: 'POST',
        redirect: 'manual',
        headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: cookies.header() },
        body: new URLSearchParams({ status: 'Aprobado' })
    });
    assert.equal(confirmDonation.status, 302);
    assert.equal((await Beneficiary.findById(juan._id)).donationsRaised, 1000);

    const approve = await fetch(`${base}/admin/solicitudes/${juan._id}/aprobar`, {
        method: 'POST', redirect: 'manual', headers: { cookie: cookies.header() }
    });
    assert.equal(approve.status, 302);
    const juanApproved = await Beneficiary.findById(juan._id);
    assert.equal(juanApproved.status, 'active');
    assert.equal(juanApproved.queueNumber, 2);
    assert.equal((await Enrollment.findOne({ beneficiaryId: juan._id })).status, 'Aprobado');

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

    const ana = await seedPerson({
        name: 'Ana Gómez', debt: '10000', alias: 'ana.mango', phone: '0971555666', queueNumber: 3
    });
    const both = await text(await fetch(`${base}/`));
    assert.match(both, /Juan Pérez/);
    assert.match(both, /Ana Gómez/);
    assert.doesNotMatch(both, /16\.000 Gs/);
    assert.doesNotMatch(both, /0971555666/);
    const stats = await text(await fetch(`${base}/estadisticas`));
    assert.match(stats, /16\.000 Gs/);
    assert.match(stats, /Deudas publicadas/);
    assert.match(stats, /Donaciones confirmadas<\/span><strong>2<\/strong>/);
    const anaOnly = await text(await fetch(`${base}/?q=ana.mango`));
    assert.match(anaOnly, /Ana Gómez/);
    assert.doesNotMatch(anaOnly, /juan\.mango/);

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
    assert.match(after, /Juan Pérez/);
    assert.doesNotMatch(after, /0981999888/);
    assert.equal((await fetch(`${base}/referencia/${juan._id}`)).status, 200);
    assert.equal((await fetch(`${base}/referencia/${ana._id}`)).status, 200);
    const closedDebt = await text(await fetch(`${base}/deuda/${juan._id}`));
    assert.match(closedDebt, /ya se cerró/);
    assert.doesNotMatch(closedDebt, /name="proof"/);

    const history = await text(await fetch(`${base}/historial`));
    assert.match(history, /Juan/);
    assert.doesNotMatch(history, /Pérez/);
    assert.doesNotMatch(history, /juan\.mango/);
    assert.doesNotMatch(history, /0981999888/);
    assert.doesNotMatch(history, new RegExp(`/referencia/${juan._id}`));
    assert.doesNotMatch(history, /Saldo del fondo/);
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
    assert.match(fondoPublico, /ya no se muestra/);
    assert.doesNotMatch(fondoPublico, /5\.000 Gs/);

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
    assert.doesNotMatch(homeFund, /Aporte de la administración/);
    assert.doesNotMatch(homeFund, /Fondo de inscripciones/);
    const anaPublic = await text(await fetch(`${base}/deuda/${ana._id}`));
    assert.match(anaPublic, /Aporte de la administración/);
    assert.doesNotMatch(anaPublic, /Fondo de inscripciones/);
    const fondoDespues = await text(await fetch(`${base}/fondo`));
    assert.doesNotMatch(fondoDespues, /3\.500 Gs/);
    const panelFund = await text(await fetch(`${base}/admin/dashboard`, { headers: { cookie: cookies.header() } }));
    assert.match(panelFund, /Donar del fondo público/);
    assert.match(panelFund, /Total de deudas/);
    assert.match(panelFund, /16\.000 Gs/);

    const hide = await fetch(`${base}/admin/beneficiarios/${ana._id}/visibilidad`, {
        method: 'POST',
        redirect: 'manual',
        headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: cookies.header() },
        body: new URLSearchParams({ listed: '0' })
    });
    assert.equal(hide.status, 302);
    const hiddenHome = await text(await fetch(`${base}/`));
    assert.doesNotMatch(hiddenHome, /Ana Gómez/);
    assert.match(hiddenHome, /Juan Pérez/);
    assert.equal((await fetch(`${base}/deuda/${ana._id}`)).status, 404);
    assert.equal((await fetch(`${base}/referencia/${ana._id}`)).status, 404);

    const show = await fetch(`${base}/admin/beneficiarios/${ana._id}/visibilidad`, {
        method: 'POST',
        redirect: 'manual',
        headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: cookies.header() },
        body: new URLSearchParams({ listed: '1' })
    });
    assert.equal(show.status, 302);
    assert.match(await text(await fetch(`${base}/`)), /Ana Gómez/);
    assert.equal((await fetch(`${base}/deuda/${ana._id}`)).status, 200);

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
            referenceImagePublic: '1',
            listed: '1'
        })
    });
    assert.equal(edit.status, 302);
    const anaEdited = await Beneficiary.findById(ana._id);
    assert.equal(anaEdited.debtAmount, 8000);
    assert.equal(anaEdited.listed, true);

    const panel = await text(await fetch(`${base}/admin/estadisticas`, { headers: { cookie: cookies.header() } }));
    assert.match(panel, /Aportes confirmados/);
    const checks = await text(await fetch(`${base}/admin/comprobantes?estado=todos`, { headers: { cookie: cookies.header() } }));
    assert.match(checks, /Inscripción/);
    assert.match(checks, /Ana Gómez/);
    const adminList = await text(await fetch(`${base}/admin/beneficiarios`, { headers: { cookie: cookies.header() } }));
    assert.match(adminList, /Ocultar/);
    assert.match(adminList, /Mostrar/);
});
