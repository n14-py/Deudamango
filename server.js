// Deuda Mango
// Marketplace público de deudas: cada publicación tiene su enlace y se puede apoyar a cualquiera.
// Los registros nuevos están pausados. El fondo interno no se muestra en el sitio.
// Misma base que Dona Paraguay: Express, EJS, MongoDB, sesiones, Passport,
// Cloudinary/Multer y revisión manual de comprobantes.
// Los datos viven en otra base (por defecto "deudamango") para no alterar Dona Paraguay.
// No hay cuentas de visitantes ni pasarela de pago: el aporte se transfiere al alias de esa deuda
// y el administrador confirma el comprobante.

require('dotenv').config();

const express = require('express');
const session = require('express-session');
const MongoStore = require('connect-mongo');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const mongoose = require('mongoose');
const bcrypt = require('bcrypt');
const multer = require('multer');
const ejs = require('ejs');
const cloudinary = require('cloudinary').v2;
const { CloudinaryStorage } = require('multer-storage-cloudinary');
const passport = require('passport');
const LocalStrategy = require('passport-local').Strategy;
const rateLimit = require('express-rate-limit');
const { JSDOM } = require('jsdom');
const DOMPurify = require('dompurify');
const nodemailer = require('nodemailer');
const cookieParser = require('cookie-parser');

const purify = DOMPurify(new JSDOM('').window);
const app = express();
const PORT = process.env.PORT || 3000;
const DB_NAME = process.env.MONGODB_DB_NAME || 'deudamango';
const SOLIDARITY_RATE = 0.5;
const MIN_MONEY = 1000;
const MAX_DEBT = 1000000000;
const MAX_DONATION = 100000000;
const PRESET_AMOUNTS = [1000, 2000, 5000, 10000];
const ENROLLMENT_CHOICES = [2000, 5000, 10000];
const PAGE_SIZE = 12;
const RESERVED_SLUGS = new Set([
    'admin', 'deuda', 'publicar', 'historial', 'como-funciona', 'condiciones', 'privacidad',
    'preguntas', 'confianza', 'transparencia', 'fondo', 'colaborar', 'referencia', 'estadisticas',
    'donaciones', 'comprobantes', 'responsabilidades', 'mi-fila', 'aporte-recibido', 'buscar',
    'registros', 'uploads', 'css', 'favicon.ico', 'robots.txt'
]);
const DEFAULT_NOTICE_TITLE = 'Estamos trabajando para mejorar DeudaMango.';
const DEFAULT_NOTICE_BODY = [
    'Gracias a las más de 300 personas que confiaron en esta iniciativa.',
    'Estamos preparando una nueva etapa para que ayudar sea más sencillo y para que cada persona pueda recibir apoyo directamente a través de su publicación.',
    'Ahora podés elegir libremente a quién ayudar.',
    'Por el momento, los nuevos registros de deudores están temporalmente suspendidos. Tenemos más solicitudes de ayuda que donaciones disponibles y estamos trabajando para mejorar el funcionamiento de la plataforma.',
    'Esto es solo el comienzo. Pronto tendremos nuevas mejoras y funcionalidades.',
    'Gracias por acompañarnos.'
].join('\n\n');

const FUND_LABELS = {
    inscripcion: 'Inscripción',
    reintegro_siguiente: '50% para la siguiente persona',
    reintegro_reserva: 'Reserva del reintegro',
    asignacion: 'Asignación a una persona',
    ajuste: 'Ajuste del administrador'
};
const FUND_DONATION_LABEL = 'Donación del Fondo de inscripciones de Deuda Mango';

function expose(message, status = 400) {
    const err = new Error(message);
    err.status = status;
    err.expose = true;
    return err;
}

function withDatabase(uri, dbName) {
    if (!/^[a-zA-Z0-9_-]+$/.test(dbName)) throw new Error('Nombre de base de datos inválido.');
    const forbidden = new Set(['donaparaguay', 'donaparaguay_db', 'admin', 'local', 'config']);
    if (forbidden.has(dbName)) {
        throw new Error('Deuda Mango no puede usar la base de Dona Paraguay.');
    }
    const match = String(uri || '').match(/^(mongodb(?:\+srv)?:\/\/[^/?]+)(?:\/[^?]*)?(\?.*)?$/);
    if (!match) throw new Error('MONGODB_URI no tiene un formato reconocible.');
    return `${match[1]}/${dbName}${match[2] || ''}`;
}

const MONGO_URI = withDatabase(process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017/deudamango', DB_NAME);

function solidaritySplit(amount) {
    const received = Math.max(0, Math.round(Number(amount) || 0));
    const share = Math.floor(received * SOLIDARITY_RATE);
    return { received, share, reserve: received - share };
}

function parseGs(value) {
    if (typeof value === 'number' && Number.isFinite(value)) return Math.round(value);
    const digits = String(value ?? '').replace(/[^\d]/g, '');
    if (!digits) return NaN;
    const n = Number(digits);
    return Number.isSafeInteger(n) ? n : NaN;
}

function cleanText(value, max) {
    return purify.sanitize(String(value || ''), { ALLOWED_TAGS: [], ALLOWED_ATTR: [] })
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, max);
}

function cleanMultiline(value, max) {
    return purify.sanitize(String(value || ''), { ALLOWED_TAGS: [], ALLOWED_ATTR: [] })
        .replace(/\r\n/g, '\n')
        .replace(/[ \t]+\n/g, '\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim()
        .slice(0, max);
}

function cleanAlias(value) {
    const text = cleanText(value, 40);
    if (text.length < 3) return '';
    if (!/^[\p{L}\p{N}._@+\- ]+$/u.test(text)) return '';
    return text;
}

function cleanPhone(value) {
    const text = String(value || '').trim();
    if (!text) return '';
    if (!/^[0-9+\s()-]{6,20}$/.test(text)) return null;
    return text;
}

function escapeRegex(value) {
    return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function formatGs(n) {
    return `${new Intl.NumberFormat('es-PY').format(Number(n) || 0)} Gs`;
}

function formatQueue(n) {
    return String(Number(n) || 0).padStart(3, '0');
}

function firstName(name) {
    const clean = String(name || '').trim();
    return clean ? clean.split(/\s+/)[0] : 'Alguien';
}

function formatDate(date) {
    if (!date) return '';
    return new Date(date).toLocaleString('es-PY', {
        timeZone: 'America/Asuncion',
        day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit'
    });
}

function progressOf(person) {
    const donations = person?.donationsRaised || 0;
    const solidarity = person?.solidarityReceived || 0;
    const raised = donations + solidarity;
    const goal = person?.debtAmount || 0;
    const pct = goal > 0 ? Math.min(100, Math.round((raised / goal) * 100)) : 0;
    return {
        donations, solidarity, raised, goal, pct,
        remaining: Math.max(0, goal - raised),
        reached: goal > 0 && raised >= goal
    };
}

function escapeHtml(value) {
    return String(value ?? '').replace(/[&<>"']/g, (ch) => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[ch]));
}

function buildShareMessage(baseUrl) {
    return [
        'Deuda Mango',
        '',
        'Actualizamos la plataforma: ahora podés elegir a quién ayudar.',
        'Todas las deudas están publicadas, sin fila y sin un orden fijo.',
        'Por el momento no aceptamos nuevos deudores.',
        '',
        'No tenemos nada que ver con Mango. No pedimos cédula, cuenta ni datos personales.',
        '',
        baseUrl
    ].join('\n');
}

function whatsappLink(baseUrl) {
    return `https://wa.me/?text=${encodeURIComponent(buildShareMessage(baseUrl))}`;
}

function requestBaseUrl(req) {
    if (process.env.BASE_URL) return process.env.BASE_URL.replace(/\/$/, '');
    return `${req.protocol}://${req.get('host')}`;
}

function fileLink(type, id, url) {
    if (!url) return '';
    if (/^https?:\/\//i.test(url) || url.startsWith('/uploads/')) return url;
    return `/admin/archivo/${type}/${id}`;
}

function navActive(currentPath, href) {
    if (href === '/admin/dashboard') return currentPath === href || currentPath === '/admin';
    return currentPath === href || currentPath.startsWith(`${href}/`);
}

const PUBLIC_STATUSES = ['pending', 'waiting', 'active', 'completed'];

function statusLabel(status) {
    return {
        pending: 'Pendiente',
        rejected: 'Rechazada',
        waiting: 'En espera',
        active: 'En turno',
        completed: 'Deuda cancelada',
        retirado: 'Retirada',
        Pendiente: 'Pendiente',
        Aprobado: 'Confirmado',
        Rechazado: 'Rechazado'
    }[status] || status;
}

function isMarketplaceVisible(person) {
    if (!person) return false;
    if (person.listed === true) return true;
    if (person.listed === false) return false;
    return PUBLIC_STATUSES.includes(person.status);
}

function marketplaceFilter() {
    return {
        $or: [
            { listed: true },
            { listed: null, status: { $in: PUBLIC_STATUSES } }
        ]
    };
}

function shuffle(list) {
    const copy = list.slice();
    for (let i = copy.length - 1; i > 0; i -= 1) {
        const j = crypto.randomInt(0, i + 1);
        const swap = copy[i];
        copy[i] = copy[j];
        copy[j] = swap;
    }
    return copy;
}

function shuffleSeeded(list, seed) {
    let state = (Number(seed) >>> 0) || 1;
    const rand = () => {
        state = (Math.imul(1664525, state) + 1013904223) >>> 0;
        return state / 4294967296;
    };
    const copy = list.slice();
    for (let i = copy.length - 1; i > 0; i -= 1) {
        const j = Math.floor(rand() * (i + 1));
        const swap = copy[i];
        copy[i] = copy[j];
        copy[j] = swap;
    }
    return copy;
}

function slugBase(alias) {
    const base = String(alias || '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '')
        .slice(0, 32);
    return base.length >= 3 ? base : 'deuda';
}

function storyExcerpt(story, max = 140) {
    const text = String(story || '').replace(/\s+/g, ' ').trim();
    if (!text) return '';
    if (text.length <= max) return text;
    return `${text.slice(0, max - 1).trim()}…`;
}

function debtShareMessage(person, url) {
    return `Estoy compartiendo esta publicación de DeudaMango. Si querés ayudar, podés conocer su historia acá: ${url}`;
}

function hashProof(file) {
    if (!file) return '';
    if (file.buffer && file.buffer.length) {
        return crypto.createHash('sha256').update(file.buffer).digest('hex');
    }
    const filePath = file.path || '';
    if (!filePath || /^https?:\/\//i.test(filePath)) return '';
    try {
        return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
    } catch (err) {
        return '';
    }
}

async function assignSlug(person) {
    if (!person) return '';
    if (person.slug) return person.slug;
    const base = slugBase(person.mangoAlias);
    for (let n = 1; n < 1000; n += 1) {
        const slug = n === 1 ? base : `${base}${n}`;
        if (RESERVED_SLUGS.has(slug)) continue;
        const taken = await Beneficiary.exists({ slug, _id: { $ne: person._id } });
        if (taken) continue;
        person.slug = slug;
        try {
            await person.save();
            return slug;
        } catch (err) {
            if (err && err.code === 11000) {
                person.slug = undefined;
                continue;
            }
            throw err;
        }
    }
    throw new Error('No se pudo asignar un enlace a la deuda.');
}

function publicDonorLabel(label) {
    const text = String(label || '').trim();
    if (!text || text === FUND_DONATION_LABEL) return 'Aporte de la administración';
    return text;
}

function publicDonation(d) {
    return {
        amount: d.amount,
        donorLabel: publicDonorLabel(d.donorLabel),
        message: d.message || '',
        createdAt: d.createdAt,
        queueNumber: d.beneficiaryId?.queueNumber,
        firstName: d.beneficiaryId?.displayName ? firstName(d.beneficiaryId.displayName) : ''
    };
}

function storedFile(file) {
    if (!file) return '';
    const filePath = file.path || '';
    if (/^https?:\/\//i.test(filePath)) return filePath;
    const publicRoot = path.resolve(__dirname, 'public');
    const resolved = path.resolve(filePath);
    if (resolved === publicRoot || resolved.startsWith(publicRoot + path.sep)) {
        return `/${path.relative(publicRoot, resolved).split(path.sep).join('/')}`;
    }
    return resolved;
}

function setFlash(req, type, message) {
    req.session.flash = { type, message };
}

function safeBack(req) {
    const ref = req.get('referer') || '';
    try {
        const url = new URL(ref);
        if (url.host === req.get('host')) return `${url.pathname}${url.search}`;
    } catch (err) { /* sin referer usable */ }
    return '/admin/dashboard';
}

function bind(query, session) {
    return session ? query.session(session) : query;
}

function saveOptions(session) {
    return session ? { session } : undefined;
}

// =============================================
// MODELOS
// =============================================
const adminSchema = new mongoose.Schema({
    username: { type: String, default: 'admin' },
    email: { type: String, required: true, unique: true, lowercase: true, trim: true },
    password: { type: String, required: true },
    role: { type: String, enum: ['Admin'], default: 'Admin' }
}, { timestamps: true });

const siteConfigSchema = new mongoose.Schema({
    configKey: { type: String, default: 'main_config', unique: true },
    enrollmentFee: { type: Number, default: 2000, min: MIN_MONEY },
    communityMangoAlias: { type: String, default: '' },
    communityMangoHolder: { type: String, default: '' },
    registrationsOpen: { type: Boolean, default: false },
    randomOrder: { type: Boolean, default: true },
    showPublicStats: { type: Boolean, default: true },
    updateNoticeEnabled: { type: Boolean, default: true },
    updateNoticeTitle: { type: String, default: DEFAULT_NOTICE_TITLE },
    updateNoticeBody: { type: String, default: DEFAULT_NOTICE_BODY }
});

const beneficiarySchema = new mongoose.Schema({
    queueNumber: { type: Number, unique: true, sparse: true },
    displayName: { type: String, required: true, trim: true },
    debtAmount: { type: Number, required: true, min: 1 },
    donationsRaised: { type: Number, default: 0 },
    solidarityReceived: { type: Number, default: 0 },
    mangoAlias: { type: String, required: true },
    slug: { type: String, unique: true, sparse: true },
    story: { type: String, default: '' },
    referenceImageUrl: { type: String, required: true },
    referenceImagePublic: { type: Boolean, default: true },
    listed: { type: Boolean },
    contactPhone: { type: String, default: '' },
    status: {
        type: String,
        enum: ['pending', 'rejected', 'waiting', 'active', 'completed', 'retirado'],
        default: 'pending',
        index: true
    },
    rejectionReason: { type: String, default: '' },
    adminNotes: { type: String, default: '' },
    approvedAt: Date,
    activatedAt: Date,
    completedAt: Date
}, { timestamps: true });

const enrollmentSchema = new mongoose.Schema({
    beneficiaryId: { type: mongoose.Schema.Types.ObjectId, ref: 'Beneficiary', required: true, unique: true },
    amount: { type: Number, required: true },
    proofImageUrl: { type: String, required: true },
    status: { type: String, enum: ['Pendiente', 'Aprobado', 'Rechazado'], default: 'Pendiente', index: true },
    reviewedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin' },
    reviewedAt: Date
}, { timestamps: true });

const donationSchema = new mongoose.Schema({
    beneficiaryId: { type: mongoose.Schema.Types.ObjectId, ref: 'Beneficiary', required: true, index: true },
    amount: { type: Number, required: true, min: 1 },
    proofImageUrl: { type: String, default: '' },
    proofHash: { type: String, default: '', index: true },
    donorLabel: { type: String, default: '' },
    message: { type: String, default: '' },
    status: { type: String, enum: ['Pendiente', 'Aprobado', 'Rechazado'], default: 'Pendiente', index: true },
    source: { type: String, enum: ['publico', 'admin'], default: 'publico' },
    reviewedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin' },
    reviewedAt: Date,
    reviewNote: { type: String, default: '' }
}, { timestamps: true });

const cancellationSchema = new mongoose.Schema({
    beneficiaryId: { type: mongoose.Schema.Types.ObjectId, ref: 'Beneficiary', required: true, unique: true },
    queueNumber: Number,
    debtAmount: Number,
    donationsRaised: Number,
    solidarityReceived: Number,
    paymentMade: { type: Number, required: true, min: 0 },
    notes: { type: String, default: '' },
    registeredBy: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin' }
}, { timestamps: true });

const refundSchema = new mongoose.Schema({
    beneficiaryId: { type: mongoose.Schema.Types.ObjectId, ref: 'Beneficiary', required: true, unique: true },
    cancellationId: { type: mongoose.Schema.Types.ObjectId, ref: 'Cancellation', required: true },
    amountReceived: { type: Number, required: true, min: 0 },
    solidarityShare: { type: Number, required: true, min: 0 },
    reserveShare: { type: Number, required: true, min: 0 },
    allocatedToId: { type: mongoose.Schema.Types.ObjectId, ref: 'Beneficiary', default: null },
    allocatedAmount: { type: Number, default: 0 },
    notes: { type: String, default: '' },
    verifiedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin' }
}, { timestamps: true });

const fundMovementSchema = new mongoose.Schema({
    kind: {
        type: String,
        enum: ['inscripcion', 'reintegro_siguiente', 'reintegro_reserva', 'asignacion', 'ajuste'],
        required: true
    },
    amount: { type: Number, required: true },
    beneficiaryId: { type: mongoose.Schema.Types.ObjectId, ref: 'Beneficiary' },
    refundId: { type: mongoose.Schema.Types.ObjectId, ref: 'Refund' },
    enrollmentId: { type: mongoose.Schema.Types.ObjectId, ref: 'Enrollment' },
    note: { type: String, default: '' },
    adminId: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin' }
}, { timestamps: true });

const auditLogSchema = new mongoose.Schema({
    adminId: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin' },
    action: { type: String, required: true },
    beneficiaryId: { type: mongoose.Schema.Types.ObjectId, ref: 'Beneficiary' },
    details: { type: String, default: '' }
}, { timestamps: true });

const counterSchema = new mongoose.Schema({
    name: { type: String, unique: true },
    seq: { type: Number, default: 0 }
});

const Admin = mongoose.model('Admin', adminSchema);
const SiteConfig = mongoose.model('SiteConfig', siteConfigSchema);
const Beneficiary = mongoose.model('Beneficiary', beneficiarySchema);
const Enrollment = mongoose.model('Enrollment', enrollmentSchema);
const Donation = mongoose.model('Donation', donationSchema);
const Cancellation = mongoose.model('Cancellation', cancellationSchema);
const Refund = mongoose.model('Refund', refundSchema);
const FundMovement = mongoose.model('FundMovement', fundMovementSchema);
const AuditLog = mongoose.model('AuditLog', auditLogSchema);
const Counter = mongoose.model('Counter', counterSchema);

async function ensureAdmin() {
    const email = (process.env.ADMIN_EMAIL || '').trim().toLowerCase();
    const password = process.env.ADMIN_PASSWORD || '';
    if (!email || !password) {
        const count = await Admin.countDocuments();
        if (!count) console.log('⚠️ No hay administrador. Definí ADMIN_EMAIL y ADMIN_PASSWORD.');
        return;
    }
    const existing = await Admin.findOne({ email });
    if (existing) {
        if (process.env.ADMIN_RESET_PASSWORD === 'true') {
            existing.password = await bcrypt.hash(password, 10);
            await existing.save();
            console.log('✅ Contraseña de administrador actualizada.');
        }
        return;
    }
    await Admin.create({
        email,
        password: await bcrypt.hash(password, 10),
        username: 'admin',
        role: 'Admin'
    });
    console.log('✅ Administrador inicial creado desde ADMIN_EMAIL.');
}

async function ensureCollections() {
    const models = [Admin, SiteConfig, Beneficiary, Enrollment, Donation, Cancellation, Refund, FundMovement, AuditLog, Counter];
    for (const model of models) {
        try { await model.createCollection(); } catch (err) { /* la colección ya existe */ }
    }
    await Counter.updateOne({ name: 'queue' }, { $setOnInsert: { seq: 0 } }, { upsert: true });
}

async function ensureConfig() {
    let config = await SiteConfig.findOne({ configKey: 'main_config' });
    if (!config) {
        config = await SiteConfig.create({
            configKey: 'main_config',
            enrollmentFee: 2000,
            communityMangoAlias: '',
            communityMangoHolder: ''
        });
    }
    return config;
}

async function fundBalance(session) {
    const agg = FundMovement.aggregate([{ $group: { _id: null, total: { $sum: '$amount' } } }]);
    if (session) agg.session(session);
    const rows = await agg;
    return rows[0]?.total || 0;
}

async function addMovement(data) {
    const movement = new FundMovement(data);
    await movement.save(saveOptions(data.session));
    return movement;
}

async function audit(admin, action, details, beneficiaryId, session) {
    const doc = new AuditLog({
        adminId: admin?._id,
        action,
        details,
        beneficiaryId: beneficiaryId || undefined
    });
    await doc.save(saveOptions(session));
}

async function nextQueueNumber(session) {
    const options = { new: true, upsert: true, setDefaultsOnInsert: true };
    if (session) options.session = session;
    const counter = await Counter.findOneAndUpdate({ name: 'queue' }, { $inc: { seq: 1 } }, options);
    return counter.seq;
}

async function allocatePendingSolidarity(target, session) {
    if (!target) return 0;
    const pending = await bind(
        Refund.find({ allocatedToId: null, solidarityShare: { $gt: 0 } }).sort({ createdAt: 1 }),
        session
    );
    let total = 0;
    for (const refund of pending) {
        if (refund.allocatedToId) continue;
        refund.allocatedToId = target._id;
        refund.allocatedAmount = refund.solidarityShare;
        await refund.save(saveOptions(session));
        await addMovement({
            kind: 'asignacion',
            amount: -refund.solidarityShare,
            beneficiaryId: target._id,
            refundId: refund._id,
            note: `50% del reintegro confirmado para #${formatQueue(target.queueNumber)}`,
            session
        });
        total += refund.solidarityShare;
    }
    if (total > 0) {
        target.solidarityReceived = (target.solidarityReceived || 0) + total;
        await target.save(saveOptions(session));
    }
    return total;
}

async function promoteNext(session) {
    const active = await bind(Beneficiary.findOne({ status: 'active' }), session);
    if (active) return active;
    const next = await bind(Beneficiary.findOne({ status: 'waiting' }).sort({ queueNumber: 1 }), session);
    if (!next) return null;
    next.status = 'active';
    next.activatedAt = new Date();
    await next.save(saveOptions(session));
    await allocatePendingSolidarity(next, session);
    return next;
}

async function nextInLine(session) {
    const active = await bind(Beneficiary.findOne({ status: 'active' }), session);
    if (active) return active;
    return bind(Beneficiary.findOne({ status: 'waiting' }).sort({ queueNumber: 1 }), session);
}

async function recordRefund({ beneficiary, cancellation, amountReceived, admin, notes, session }) {
    const existing = await bind(Refund.findOne({ beneficiaryId: beneficiary._id }), session);
    if (existing) throw expose('El reintegro de esta persona ya fue registrado.');
    const split = solidaritySplit(amountReceived);
    const refund = new Refund({
        beneficiaryId: beneficiary._id,
        cancellationId: cancellation._id,
        amountReceived: split.received,
        solidarityShare: split.share,
        reserveShare: split.reserve,
        notes: notes || '',
        verifiedBy: admin._id
    });
    await refund.save(saveOptions(session));
    if (split.share > 0) {
        await addMovement({
            kind: 'reintegro_siguiente',
            amount: split.share,
            beneficiaryId: beneficiary._id,
            refundId: refund._id,
            note: `50% del reintegro verificado de #${formatQueue(beneficiary.queueNumber)}`,
            adminId: admin._id,
            session
        });
    }
    if (split.reserve > 0) {
        await addMovement({
            kind: 'reintegro_reserva',
            amount: split.reserve,
            beneficiaryId: beneficiary._id,
            refundId: refund._id,
            note: `Reserva del reintegro de #${formatQueue(beneficiary.queueNumber)}. Mango no garantiza este monto: se registró lo recibido.`,
            adminId: admin._id,
            session
        });
    }
    await audit(admin, 'registrar_reintegro', `Reintegro verificado de ${formatGs(split.received)}. A la siguiente: ${formatGs(split.share)}.`, beneficiary._id, session);
    return refund;
}

function transactionsUnsupported(err) {
    const msg = String(err?.message || '');
    return err?.code === 20 || /replica set/i.test(msg) || /Transaction numbers are only allowed/i.test(msg);
}

let transactionMode;
async function withOptionalTransaction(work) {
    if (transactionMode === 'standalone') return work(null);
    const session = await mongoose.startSession();
    try {
        let result;
        await session.withTransaction(async () => {
            result = await work(session);
        });
        transactionMode = 'replica';
        return result;
    } catch (err) {
        if (transactionMode === 'replica' || !transactionsUnsupported(err)) throw err;
        transactionMode = 'standalone';
        return work(null);
    } finally {
        await session.endSession();
    }
}

async function collectStats() {
    const now = new Date();
    const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);
    const [
        pendingRequests, pendingDonations, waiting, active, completed, rejected,
        monthDonations, allDonations, enrollments, refunds, balance, debtTotals
    ] = await Promise.all([
        Beneficiary.countDocuments({ status: 'pending' }),
        Donation.countDocuments({ status: 'Pendiente' }),
        Beneficiary.countDocuments({ status: 'waiting' }),
        Beneficiary.findOne({ status: 'active' }),
        Beneficiary.countDocuments({ status: 'completed' }),
        Beneficiary.countDocuments({ status: 'rejected' }),
        Donation.aggregate([
            { $match: { status: 'Aprobado', createdAt: { $gte: startOfMonth } } },
            { $group: { _id: null, total: { $sum: '$amount' }, count: { $sum: 1 } } }
        ]),
        Donation.aggregate([
            { $match: { status: 'Aprobado' } },
            { $group: { _id: null, total: { $sum: '$amount' }, count: { $sum: 1 } } }
        ]),
        Enrollment.aggregate([
            { $match: { status: 'Aprobado' } },
            { $group: { _id: null, total: { $sum: '$amount' }, count: { $sum: 1 } } }
        ]),
        Refund.aggregate([
            { $group: { _id: null, received: { $sum: '$amountReceived' }, share: { $sum: '$solidarityShare' }, count: { $sum: 1 } } }
        ]),
        fundBalance(null),
        Beneficiary.aggregate([
            { $match: { status: { $in: ['pending', 'waiting', 'active', 'completed'] } } },
            { $group: { _id: null, count: { $sum: 1 }, total: { $sum: '$debtAmount' } } }
        ])
    ]);
    const progress = progressOf(active);
    return {
        pendingRequests,
        pendingDonations,
        waiting,
        active,
        progress,
        goalReady: !!(active && progress.reached),
        completed,
        rejected,
        monthDonations: monthDonations[0] || { total: 0, count: 0 },
        allDonations: allDonations[0] || { total: 0, count: 0 },
        enrollments: enrollments[0] || { total: 0, count: 0 },
        refunds: refunds[0] || { received: 0, share: 0, count: 0 },
        balance,
        debtTotals: debtTotals[0] || { count: 0, total: 0 }
    };
}

// =============================================
// ARCHIVOS: Cloudinary si está configurado; disco local si no.
// =============================================
fs.mkdirSync(path.join(__dirname, 'private', 'proofs'), { recursive: true });
fs.mkdirSync(path.join(__dirname, 'private', 'referencias'), { recursive: true });

const cloudinaryReady = Boolean(
    process.env.CLOUDINARY_CLOUD_NAME &&
    process.env.CLOUDINARY_API_KEY &&
    process.env.CLOUDINARY_API_SECRET
);

let storage;
if (cloudinaryReady) {
    cloudinary.config({
        cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
        api_key: process.env.CLOUDINARY_API_KEY,
        api_secret: process.env.CLOUDINARY_API_SECRET
    });
    storage = new CloudinaryStorage({
        cloudinary,
        params: {
            folder: (req, file) => {
                if (file.fieldname === 'proof' || file.fieldname === 'enrollmentProof') return 'deudamango/proofs';
                return 'deudamango/referencias';
            },
            resource_type: 'image',
            allowed_formats: ['jpeg', 'png', 'jpg', 'webp'],
            transformation: [{ quality: 'auto:good', fetch_format: 'auto' }]
        }
    });
    console.log('✅ Imágenes en Cloudinary, carpetas deudamango/.');
} else {
    storage = multer.diskStorage({
        destination: (req, file, cb) => {
            const dir = (file.fieldname === 'proof' || file.fieldname === 'enrollmentProof')
                ? path.join(__dirname, 'private', 'proofs')
                : path.join(__dirname, 'private', 'referencias');
            fs.mkdirSync(dir, { recursive: true });
            cb(null, dir);
        },
        filename: (req, file, cb) => {
            const ext = path.extname(file.originalname || '').toLowerCase();
            const safeExt = ['.jpg', '.jpeg', '.png', '.webp'].includes(ext) ? ext : '.jpg';
            cb(null, `${Date.now()}-${crypto.randomBytes(8).toString('hex')}${safeExt}`);
        }
    });
    console.log('⚠️ Cloudinary no está configurado. Las imágenes se guardan en este servidor.');
}

function imageFilter(req, file, cb) {
    const okType = ['image/jpeg', 'image/png', 'image/webp'].includes(file.mimetype);
    const ext = path.extname(file.originalname || '').toLowerCase();
    const okExt = !ext || ['.jpg', '.jpeg', '.png', '.webp'].includes(ext);
    if (!okType || !okExt) return cb(expose('Solo se aceptan imágenes JPG, PNG o WEBP.'));
    cb(null, true);
}

const upload = multer({
    storage,
    fileFilter: imageFilter,
    limits: { fileSize: 5 * 1024 * 1024, files: 3 }
});

function uploadErrorMessage(err) {
    if (err?.code === 'LIMIT_FILE_SIZE') return 'La imagen supera el máximo de 5 MB.';
    return err?.message || 'No se pudo subir la imagen.';
}

// =============================================
// CORREO OPCIONAL
// =============================================
let adminTransporter = null;
if (process.env.ADMIN_EMAIL_USER && process.env.ADMIN_EMAIL_PASS) {
    adminTransporter = nodemailer.createTransport({
        service: 'gmail',
        auth: { user: process.env.ADMIN_EMAIL_USER, pass: process.env.ADMIN_EMAIL_PASS }
    });
}

async function sendAdminNotificationEmail({ subject, message, actionUrl }) {
    if (!adminTransporter || !process.env.ADMIN_EMAIL_RECIPIENT) return;
    try {
        const html = await ejs.renderFile(path.join(__dirname, 'views', 'emails', 'admin-notification.html'), {
            subject, message, actionUrl
        });
        await adminTransporter.sendMail({
            from: `"Deuda Mango" <${process.env.ADMIN_EMAIL_USER}>`,
            to: process.env.ADMIN_EMAIL_RECIPIENT,
            subject: `Deuda Mango: ${subject}`,
            html
        });
    } catch (err) {
        console.error('No se pudo enviar el aviso al administrador:', err.message);
    }
}

// =============================================
// APP
// =============================================
app.disable('x-powered-by');
app.set('trust proxy', 1);
app.set('views', path.join(__dirname, 'views'));
app.set('view engine', 'html');
app.engine('html', ejs.renderFile);

const skipLimiter = process.env.NODE_ENV === 'test';
const loginLimiter = skipLimiter ? (req, res, next) => next() : rateLimit({
    windowMs: 15 * 60 * 1000, max: 15,
    message: 'Demasiados intentos. Probá de nuevo en 15 minutos.',
    standardHeaders: true, legacyHeaders: false
});
const formLimiter = skipLimiter ? (req, res, next) => next() : rateLimit({
    windowMs: 15 * 60 * 1000, max: 20,
    message: 'Demasiados envíos. Probá de nuevo en unos minutos.',
    standardHeaders: true, legacyHeaders: false
});

app.use(cookieParser());
app.use(express.urlencoded({ extended: true, limit: '1mb' }));
app.use(express.json({ limit: '1mb' }));

const sessionStore = MongoStore.create({
    mongoUrl: MONGO_URI,
    collectionName: 'sessions',
    ttl: 10 * 24 * 60 * 60
});

app.use(session({
    secret: process.env.SESSION_SECRET || 'deuda-mango-dev-secret',
    resave: false,
    saveUninitialized: false,
    store: sessionStore,
    cookie: {
        maxAge: 10 * 24 * 60 * 60 * 1000,
        secure: process.env.NODE_ENV === 'production',
        httpOnly: true,
        sameSite: 'lax'
    }
}));

app.use(passport.initialize());
app.use(passport.session());
app.use(express.static(path.join(__dirname, 'public')));

passport.use(new LocalStrategy({ usernameField: 'email' }, async (email, password, done) => {
    try {
        const admin = await Admin.findOne({ email: String(email || '').toLowerCase().trim() });
        if (!admin) return done(null, false, { message: 'Credenciales incorrectas.' });
        const match = await bcrypt.compare(password, admin.password);
        if (!match) return done(null, false, { message: 'Credenciales incorrectas.' });
        return done(null, admin);
    } catch (err) {
        return done(err);
    }
}));
passport.serializeUser((user, done) => done(null, user.id));
passport.deserializeUser(async (id, done) => {
    try {
        done(null, await Admin.findById(id));
    } catch (err) {
        done(err);
    }
});

function requireAdmin(req, res, next) {
    if (req.isAuthenticated() && req.user && req.user.role === 'Admin') return next();
    if (req.method === 'GET') return res.redirect('/admin/login');
    return res.status(403).render('error', { title: 'Acceso denegado', message: 'Acceso denegado.' });
}

app.use((req, res, next) => {
    res.locals.currentUser = null;
    res.locals.flash = null;
    res.locals.path = req.path;
    res.locals.formatGs = formatGs;
    res.locals.formatQueue = formatQueue;
    res.locals.formatDate = formatDate;
    res.locals.progressOf = progressOf;
    res.locals.firstName = firstName;
    res.locals.navActive = navActive;
    res.locals.statusLabel = statusLabel;
    res.locals.fileLink = fileLink;
    res.locals.fundLabels = FUND_LABELS;
    res.locals.presets = PRESET_AMOUNTS;
    res.locals.enrollmentChoices = ENROLLMENT_CHOICES;
    res.locals.whatsappUrl = '#';
    res.locals.activeBeneficiary = null;
    res.locals.shareImage = '';
    res.locals.baseUrl = requestBaseUrl(req);
    res.locals.siteConfig = { enrollmentFee: 2000, communityMangoAlias: '', communityMangoHolder: '' };
    res.locals.title = 'Deuda Mango';
    res.locals.description = 'Una mano puede cambiarlo todo. Conocé las historias y elegí a quién ayudar.';
    res.locals.isMarketplaceVisible = isMarketplaceVisible;
    next();
});

app.use(async (req, res, next) => {
    try {
        res.locals.currentUser = req.user || null;
        res.locals.flash = req.session.flash || null;
        delete req.session.flash;
        res.locals.siteConfig = await ensureConfig();
        const active = await Beneficiary.findOne({ status: 'active' });
        res.locals.activeBeneficiary = active;
        const base = requestBaseUrl(req);
        res.locals.baseUrl = base;
        res.locals.whatsappUrl = whatsappLink(base);
        res.locals.canonicalUrl = '';
        res.locals.ogType = 'website';
        res.locals.noticeKey = crypto.createHash('sha256')
            .update(`${res.locals.siteConfig.updateNoticeTitle || ''}\n${res.locals.siteConfig.updateNoticeBody || ''}`)
            .digest('hex')
            .slice(0, 12);
        res.locals.showPublicStats = res.locals.siteConfig.showPublicStats !== false;
        if (active?.referenceImagePublic && active.referenceImageUrl) {
            res.locals.shareImage = `${base}/referencia/${active._id}`;
        }
        next();
    } catch (err) {
        next(err);
    }
});

// =============================================
// PÚBLICO
// =============================================
function searchRank(person, needle) {
    const alias = person.mangoAlias.toLowerCase();
    const slug = String(person.slug || '').toLowerCase();
    const name = person.displayName.toLowerCase();
    if (alias === needle || slug === needle) return 0;
    if (name === needle) return 1;
    return 2;
}

async function presentPublic(person) {
    const slug = await assignSlug(person);
    return {
        _id: person._id,
        slug,
        displayName: person.displayName,
        mangoAlias: person.mangoAlias,
        story: person.story || '',
        excerpt: storyExcerpt(person.story),
        status: person.status,
        referenceImagePublic: !!person.referenceImagePublic,
        referenceImageUrl: person.referenceImageUrl || '',
        progress: progressOf(person)
    };
}

async function publicCatalog() {
    return Beneficiary.find(marketplaceFilter());
}

async function publicTotals(people) {
    const ids = people.map((person) => person._id);
    const confirmedCount = ids.length
        ? await Donation.countDocuments({ status: 'Aprobado', beneficiaryId: { $in: ids } })
        : 0;
    let requested = 0;
    let confirmed = 0;
    let remaining = 0;
    for (const person of people) {
        const progress = progressOf(person);
        requested += progress.goal;
        confirmed += progress.raised;
        if (person.status !== 'completed') remaining += progress.remaining;
    }
    return {
        publishedCount: people.length,
        requested,
        confirmed,
        remaining,
        confirmedCount
    };
}

app.get('/', async (req, res, next) => {
    try {
        const query = cleanText(req.query.q || '', 40);
        const page = Math.max(1, parseInt(req.query.pagina, 10) || 1);
        const config = res.locals.siteConfig;
        const freshEntry = !query && config.randomOrder !== false && req.query.pagina === undefined;
        if (freshEntry || !req.session.marketSeed) {
            req.session.marketSeed = crypto.randomInt(1, 0x7fffffff);
        }
        const people = await publicCatalog();
        const needle = query.toLowerCase();
        const matches = needle
            ? people.filter((person) => (
                person.mangoAlias.toLowerCase().includes(needle)
                || person.displayName.toLowerCase().includes(needle)
                || String(person.slug || '').toLowerCase().includes(needle)
            ))
            : people;
        let ordered;
        if (needle) ordered = matches.sort((a, b) => searchRank(a, needle) - searchRank(b, needle));
        else if (config.randomOrder !== false) ordered = shuffleSeeded(matches, req.session.marketSeed);
        else ordered = matches.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
        const totalPages = Math.max(1, Math.ceil(ordered.length / PAGE_SIZE));
        const safePage = Math.min(page, totalPages);
        const slice = ordered.slice((safePage - 1) * PAGE_SIZE, safePage * PAGE_SIZE);
        const debts = [];
        for (const person of slice) debts.push(await presentPublic(person));
        res.render('home', {
            title: 'Deuda Mango',
            description: 'Una mano puede cambiarlo todo. Conocé las historias y elegí a quién ayudar.',
            query,
            debts,
            page: safePage,
            totalPages,
            resultCount: ordered.length
        });
    } catch (err) { next(err); }
});

app.get('/estadisticas', async (req, res, next) => {
    try {
        if (res.locals.siteConfig.showPublicStats === false) {
            return res.status(404).render('error', { title: 'No encontrada', message: 'Esa sección no está publicada.' });
        }
        const people = await publicCatalog();
        res.render('estadisticas', {
            title: 'Estadísticas',
            description: 'Cifras reales de las deudas publicadas y de los aportes confirmados.',
            totals: await publicTotals(people)
        });
    } catch (err) { next(err); }
});

app.get('/como-funciona', (req, res) => res.render('como-funciona', { title: 'Cómo funciona' }));
app.get('/condiciones', (req, res) => res.render('condiciones', { title: 'Condiciones' }));
app.get('/privacidad', (req, res) => res.render('privacidad', { title: 'Privacidad' }));
app.get('/preguntas', (req, res) => res.render('preguntas', { title: 'Preguntas' }));
app.get('/confianza', (req, res) => res.redirect(301, '/transparencia'));
app.get('/transparencia', (req, res) => res.render('transparencia', { title: 'Transparencia' }));
app.get('/donaciones', (req, res) => res.render('donaciones', { title: 'Donaciones' }));
app.get('/comprobantes', (req, res) => res.render('comprobantes', { title: 'Comprobantes' }));
app.get('/responsabilidades', (req, res) => res.render('responsabilidades', { title: 'Responsabilidades' }));

app.get('/mi-fila', (req, res) => {
    const query = cleanText(req.query.alias || req.query.q || '', 40);
    res.redirect(query ? `/?q=${encodeURIComponent(query)}#buscador` : '/#buscador');
});

app.get('/fondo', (req, res) => {
    res.render('fondo', { title: 'Fondo' });
});

app.get('/historial', async (req, res, next) => {
    try {
        const people = await Beneficiary.find({ status: 'completed' }).sort({ queueNumber: 1 }).limit(100);
        const ids = people.map((p) => p._id);
        const [cancellations, refunds, donations, enrollments, balance, waitingCount] = await Promise.all([
            Cancellation.find({ beneficiaryId: { $in: ids } }),
            Refund.find({ beneficiaryId: { $in: ids } }).populate('allocatedToId', 'queueNumber displayName'),
            Donation.find({ status: 'Aprobado' }).sort({ createdAt: -1 }).limit(50).populate('beneficiaryId', 'queueNumber displayName'),
            Enrollment.aggregate([
                { $match: { status: 'Aprobado' } },
                { $group: { _id: null, total: { $sum: '$amount' }, count: { $sum: 1 } } }
            ]),
            fundBalance(null),
            Beneficiary.countDocuments({ status: 'waiting' })
        ]);
        const cancelBy = new Map(cancellations.map((c) => [String(c.beneficiaryId), c]));
        const refundBy = new Map(refunds.map((r) => [String(r.beneficiaryId), r]));
        const completed = people.map((person) => {
            const cancellation = cancelBy.get(String(person._id));
            const refund = refundBy.get(String(person._id));
            return {
                queueNumber: person.queueNumber,
                firstName: firstName(person.displayName),
                debtAmount: person.debtAmount,
                donationsRaised: person.donationsRaised,
                solidarityReceived: person.solidarityReceived,
                completedAt: person.completedAt,
                paymentMade: cancellation?.paymentMade ?? null,
                refundReceived: refund ? refund.amountReceived : null,
                solidarityShare: refund ? refund.solidarityShare : null,
                reserveShare: refund ? refund.reserveShare : null,
                allocatedQueue: refund?.allocatedToId?.queueNumber || null,
                refundPending: !refund
            };
        });
        const stats = await collectStats();
        res.render('historial', {
            title: 'Historial',
            description: 'Metas, aportes, cancelaciones y reintegros confirmados. Sin comprobantes ni datos sensibles.',
            completed,
            donations: donations.map(publicDonation),
            waitingCount,
            balance,
            enrollmentTotal: enrollments[0]?.total || 0,
            enrollmentCount: enrollments[0]?.count || 0,
            stats
        });
    } catch (err) { next(err); }
});

function renderRegistrationsClosed(req, res) {
    const status = req.method === 'GET' ? 200 : 403;
    res.status(status).render('publicar', { title: 'Registros pausados' });
}

app.get('/publicar', (req, res) => {
    if (!res.locals.siteConfig.registrationsOpen) return renderRegistrationsClosed(req, res);
    res.render('publicar-abierto', { title: 'Publicar una deuda', error: null, form: {} });
});
app.post('/publicar', formLimiter, (req, res, next) => {
    if (!res.locals.siteConfig.registrationsOpen) {
        req.resume();
        return renderRegistrationsClosed(req, res);
    }
    upload.single('reference')(req, res, (err) => {
        if (err) {
            return res.status(400).render('publicar-abierto', {
                title: 'Publicar una deuda',
                error: uploadErrorMessage(err),
                form: req.body || {}
            });
        }
        return next();
    });
}, async (req, res, next) => {
    try {
        if (!res.locals.siteConfig.registrationsOpen) return renderRegistrationsClosed(req, res);
        if (req.body.dm_extra) throw expose('No se pudo publicar la deuda.');
        const displayName = cleanText(req.body.displayName, 80);
        if (displayName.length < 3) throw expose('Escribí el nombre, entre 3 y 80 caracteres.');
        const debtAmount = parseGs(req.body.debtAmount);
        if (!Number.isInteger(debtAmount) || debtAmount < MIN_MONEY || debtAmount > MAX_DEBT) {
            throw expose('El monto de la deuda tiene que ser desde Gs. 1.000, sin centavos.');
        }
        const mangoAlias = cleanAlias(req.body.mangoAlias);
        if (!mangoAlias) throw expose('El alias tiene que tener entre 3 y 40 caracteres.');
        const story = cleanMultiline(req.body.story, 2000);
        if (!req.file) throw expose('Subí la captura de la deuda.');
        const duplicate = await Beneficiary.findOne({
            mangoAlias: new RegExp(`^${escapeRegex(mangoAlias)}$`, 'i'),
            status: { $in: ['pending', 'waiting', 'active'] }
        });
        if (duplicate) throw expose('Ya hay una deuda publicada con ese alias.');
        const person = await Beneficiary.create({
            displayName,
            debtAmount,
            mangoAlias,
            story,
            referenceImageUrl: storedFile(req.file),
            referenceImagePublic: true,
            listed: true,
            status: 'pending',
            queueNumber: await nextQueueNumber()
        });
        const slug = await assignSlug(person);
        res.redirect(`/${slug}`);
    } catch (err) {
        if (err.expose) {
            return res.status(err.status || 400).render('publicar-abierto', {
                title: 'Publicar una deuda',
                error: err.message,
                form: req.body || {}
            });
        }
        next(err);
    }
});
app.get('/publicar/recibida', (req, res) => res.redirect('/publicar'));

app.get('/colaborar', (req, res) => res.redirect('/'));
app.post('/colaborar', (req, res) => {
    req.resume();
    res.status(400).render('error', {
        title: 'Elegí una deuda',
        message: 'Los aportes se hacen desde la publicación de cada deuda. Entrá al marketplace y elegí a quién ayudar.'
    });
});
app.get('/colaborar/recibido', (req, res) => res.redirect('/aporte-recibido'));

async function findPublicDebt(id) {
    if (!mongoose.isValidObjectId(id)) return null;
    const person = await Beneficiary.findById(id).select('-contactPhone -adminNotes -rejectionReason');
    if (!isMarketplaceVisible(person)) return null;
    return person;
}

async function renderDebt(req, res, person, extra = {}) {
    const slug = await assignSlug(person);
    const [gifts, pendingCount] = await Promise.all([
        Donation.find({ beneficiaryId: person._id, status: 'Aprobado' }).sort({ createdAt: -1 }).limit(12),
        Donation.countDocuments({ beneficiaryId: person._id, status: 'Pendiente' })
    ]);
    const shareUrl = `${requestBaseUrl(req)}/${slug}`;
    const shareText = debtShareMessage(person, shareUrl);
    const progress = progressOf(person);
    res.locals.description = person.story
        ? storyExcerpt(person.story, 180)
        : `Deuda de ${person.displayName}. Confirmado ${formatGs(progress.raised)}. Falta ${formatGs(progress.remaining)}.`;
    res.locals.canonicalUrl = shareUrl;
    res.locals.ogType = 'article';
    if (person.referenceImagePublic && person.referenceImageUrl) {
        res.locals.shareImage = `${requestBaseUrl(req)}/referencia/${person._id}`;
    }
    res.render('deuda', {
        title: person.displayName,
        person,
        progress,
        pendingCount,
        donations: gifts.map((item) => ({
            amount: item.amount,
            donorLabel: publicDonorLabel(item.donorLabel),
            message: item.message || '',
            createdAt: item.createdAt
        })),
        shareUrl,
        shareText,
        pageWhatsapp: `https://wa.me/?text=${encodeURIComponent(shareText)}`,
        error: null,
        form: {},
        ...extra
    });
}

app.get('/deuda/:id', async (req, res, next) => {
    try {
        if (!mongoose.isValidObjectId(req.params.id)) {
            return res.status(404).render('error', { title: 'No encontrada', message: 'Esa deuda no está publicada.' });
        }
        const person = await Beneficiary.findById(req.params.id);
        if (!person || !isMarketplaceVisible(person)) {
            return res.status(404).render('error', { title: 'No encontrada', message: 'Esa deuda no está publicada.' });
        }
        const slug = await assignSlug(person);
        res.redirect(301, `/${slug}`);
    } catch (err) { next(err); }
});

app.post('/deuda/:id/aportar', formLimiter, (req, res, next) => {
    upload.single('proof')(req, res, async (err) => {
        if (err) {
            try {
                const person = await findPublicDebt(req.params.id);
                if (!person) return res.status(404).render('error', { title: 'No encontrada', message: 'Esa deuda no está publicada.' });
                res.status(400);
                return renderDebt(req, res, person, { error: uploadErrorMessage(err), form: req.body || {} });
            } catch (renderErr) { return next(renderErr); }
        }
        return next();
    });
}, async (req, res, next) => {
    try {
        const person = await findPublicDebt(req.params.id);
        if (!person) throw expose('Esa deuda no está publicada.', 404);
        if (person.status === 'completed') throw expose('Esta deuda ya se cerró.');
        const amount = parseGs(req.body.amount);
        if (!Number.isInteger(amount) || amount < MIN_MONEY || amount > MAX_DONATION) {
            throw expose('El aporte mínimo es de Gs. 1.000.');
        }
        if (!req.file) throw expose('Subí la foto del comprobante.');
        const proofHash = hashProof(req.file);
        if (proofHash) {
            const duplicate = await Donation.findOne({
                beneficiaryId: person._id,
                proofHash,
                status: { $in: ['Pendiente', 'Aprobado'] }
            });
            if (duplicate) throw expose('Este comprobante ya fue enviado para esta deuda.');
        }
        await Donation.create({
            beneficiaryId: person._id,
            amount,
            proofImageUrl: storedFile(req.file),
            proofHash,
            donorLabel: cleanText(req.body.donorLabel, 40),
            message: cleanText(req.body.message, 280),
            status: 'Pendiente',
            source: 'publico'
        });
        await sendAdminNotificationEmail({
            subject: 'Nuevo aporte por confirmar',
            message: `Llegó un comprobante de <strong>${escapeHtml(formatGs(amount))}</strong> para <strong>${escapeHtml(person.displayName)}</strong>. Todavía no suma hasta que se confirme.`,
            actionUrl: `${requestBaseUrl(req)}/admin/donaciones`
        });
        req.session.giftReceipt = { name: person.displayName, id: String(person._id) };
        res.redirect('/aporte-recibido');
    } catch (err) {
        if (err.expose) {
            const person = await findPublicDebt(req.params.id);
            if (!person) return res.status(404).render('error', { title: 'No encontrada', message: err.message });
            res.status(err.status || 400);
            return renderDebt(req, res, person, { error: err.message, form: req.body || {} });
        }
        next(err);
    }
});

app.get('/aporte-recibido', (req, res) => {
    res.render('colaboracion-recibida', {
        title: 'Aporte recibido',
        receipt: req.session.giftReceipt || null
    });
});

app.get('/referencia/:id', async (req, res, next) => {
    try {
        if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).end();
        const person = await Beneficiary.findById(req.params.id);
        if (!person || !isMarketplaceVisible(person) || !person.referenceImagePublic || !person.referenceImageUrl) {
            return res.status(404).end();
        }
        const url = person.referenceImageUrl;
        if (/^https?:\/\//i.test(url)) return res.redirect(url);
        const root = path.resolve(__dirname, 'private');
        const abs = path.resolve(url);
        if (!abs.startsWith(root + path.sep)) return res.status(403).end();
        res.set('Cache-Control', 'private, no-store');
        res.sendFile(abs);
    } catch (err) { next(err); }
});

// =============================================
// ADMIN
// =============================================
app.get('/admin/login', (req, res) => {
    if (req.isAuthenticated() && req.user?.role === 'Admin') return res.redirect('/admin/dashboard');
    res.render('admin/login', { title: 'Ingresar al panel', error: null });
});

app.post('/admin/login', loginLimiter, (req, res, next) => {
    passport.authenticate('local', (err, user, info) => {
        if (err) return next(err);
        if (!user) return res.status(401).render('admin/login', { title: 'Ingresar al panel', error: info?.message || 'Credenciales incorrectas.' });
        req.logIn(user, (loginErr) => {
            if (loginErr) return next(loginErr);
            return res.redirect('/admin/dashboard');
        });
    })(req, res, next);
});

app.get('/admin/logout', (req, res, next) => {
    req.logout((err) => {
        if (err) return next(err);
        res.redirect('/');
    });
});

app.get('/admin', requireAdmin, (req, res) => res.redirect('/admin/dashboard'));

app.get('/admin/dashboard', requireAdmin, async (req, res, next) => {
    try {
        const [stats, audits] = await Promise.all([
            collectStats(),
            AuditLog.find().sort({ createdAt: -1 }).limit(8)
        ]);
        res.render('admin/dashboard', { title: 'Panel', stats, audits });
    } catch (err) { next(err); }
});

app.get('/admin/solicitudes', requireAdmin, async (req, res, next) => {
    try {
        const people = await Beneficiary.find({ status: 'pending' }).sort({ createdAt: 1 });
        const enrollments = await Enrollment.find({ beneficiaryId: { $in: people.map((p) => p._id) } });
        const byId = new Map(enrollments.map((e) => [String(e.beneficiaryId), e]));
        res.render('admin/solicitudes', {
            title: 'Solicitudes',
            requests: people.map((person) => ({ person, enrollment: byId.get(String(person._id)) }))
        });
    } catch (err) { next(err); }
});

app.post('/admin/solicitudes/:id/aprobar', requireAdmin, async (req, res, next) => {
    try {
        if (!mongoose.isValidObjectId(req.params.id)) throw expose('Solicitud no encontrada.', 404);
        await withOptionalTransaction(async (session) => {
            const person = await bind(Beneficiary.findById(req.params.id), session);
            if (!person || person.status !== 'pending') throw expose('Esa solicitud ya no está pendiente.');
            const enrollment = await bind(Enrollment.findOne({ beneficiaryId: person._id }), session);
            if (!enrollment) throw expose('Falta el comprobante de inscripción.');
            if (!person.queueNumber) person.queueNumber = await nextQueueNumber(session);
            person.status = 'waiting';
            person.approvedAt = new Date();
            enrollment.status = 'Aprobado';
            enrollment.reviewedAt = new Date();
            enrollment.reviewedBy = req.user._id;
            await person.save(saveOptions(session));
            await enrollment.save(saveOptions(session));
            await addMovement({
                kind: 'inscripcion',
                amount: enrollment.amount,
                beneficiaryId: person._id,
                enrollmentId: enrollment._id,
                note: `Inscripción de #${formatQueue(person.queueNumber)} ${person.displayName}. No cuenta como aporte a la deuda.`,
                adminId: req.user._id,
                session
            });
            const active = await bind(Beneficiary.findOne({ status: 'active' }), session);
            if (!active) {
                person.status = 'active';
                person.activatedAt = new Date();
                await person.save(saveOptions(session));
                await allocatePendingSolidarity(person, session);
            }
            await audit(req.user, 'aprobar_solicitud', `#${formatQueue(person.queueNumber)} ${person.displayName} entró a la fila.`, person._id, session);
        });
        setFlash(req, 'success', 'Solicitud aprobada. La persona quedó al final de la fila.');
        res.redirect('/admin/solicitudes');
    } catch (err) {
        if (err.expose) {
            setFlash(req, 'error', err.message);
            return res.redirect('/admin/solicitudes');
        }
        next(err);
    }
});

app.post('/admin/solicitudes/:id/rechazar', requireAdmin, async (req, res, next) => {
    try {
        const reason = cleanText(req.body.reason, 400);
        if (reason.length < 5) throw expose('Escribí el motivo del rechazo.');
        const person = await Beneficiary.findById(req.params.id);
        if (!person || person.status !== 'pending') throw expose('Esa solicitud ya no está pendiente.');
        person.status = 'rejected';
        person.listed = false;
        person.rejectionReason = reason;
        await person.save();
        await Enrollment.updateOne({ beneficiaryId: person._id }, {
            status: 'Rechazado', reviewedAt: new Date(), reviewedBy: req.user._id
        });
        await audit(req.user, 'rechazar_solicitud', reason, person._id);
        setFlash(req, 'success', 'Solicitud rechazada. La deuda quedó oculta del marketplace y la inscripción no se sumó al fondo.');
        res.redirect('/admin/solicitudes');
    } catch (err) {
        if (err.expose) {
            setFlash(req, 'error', err.message);
            return res.redirect('/admin/solicitudes');
        }
        next(err);
    }
});

app.get('/admin/comprobantes', requireAdmin, async (req, res, next) => {
    try {
        const onlyPending = req.query.estado !== 'todos';
        const donationQuery = onlyPending ? { status: 'Pendiente' } : {};
        const enrollmentQuery = onlyPending ? { status: 'Pendiente' } : {};
        const [donations, enrollments] = await Promise.all([
            Donation.find(donationQuery).sort({ createdAt: -1 }).limit(100).populate('beneficiaryId', 'displayName queueNumber'),
            Enrollment.find(enrollmentQuery).sort({ createdAt: -1 }).limit(100).populate('beneficiaryId', 'displayName queueNumber status')
        ]);
        const rows = [
            ...enrollments.map((item) => ({
                kind: 'inscripcion',
                id: item._id,
                date: item.createdAt,
                amount: item.amount,
                status: item.status,
                who: item.beneficiaryId?.displayName || 'Solicitud',
                queue: item.beneficiaryId?.queueNumber,
                image: fileLink('inscripcion', item._id, item.proofImageUrl),
                href: item.beneficiaryId ? `/admin/beneficiarios/${item.beneficiaryId._id}` : '/admin/solicitudes'
            })),
            ...donations.map((item) => ({
                kind: 'aporte',
                id: item._id,
                date: item.createdAt,
                amount: item.amount,
                status: item.status,
                who: item.beneficiaryId?.displayName || 'Persona',
                queue: item.beneficiaryId?.queueNumber,
                image: fileLink('donacion', item._id, item.proofImageUrl),
                href: '/admin/donaciones'
            }))
        ].sort((a, b) => new Date(b.date) - new Date(a.date));
        res.render('admin/comprobantes', { title: 'Comprobantes', rows, onlyPending });
    } catch (err) { next(err); }
});

app.get('/admin/archivo/:type/:id', requireAdmin, async (req, res, next) => {
    try {
        const map = { donacion: [Donation, 'proofImageUrl'], inscripcion: [Enrollment, 'proofImageUrl'], referencia: [Beneficiary, 'referenceImageUrl'] };
        const spec = map[req.params.type];
        if (!spec || !mongoose.isValidObjectId(req.params.id)) return res.status(404).end();
        const doc = await spec[0].findById(req.params.id);
        const url = doc?.[spec[1]];
        if (!url) return res.status(404).end();
        if (/^https?:\/\//i.test(url)) return res.redirect(url);
        if (url.startsWith('/uploads/')) return res.redirect(url);
        const root = path.resolve(__dirname, 'private');
        const abs = path.resolve(url);
        if (!abs.startsWith(root + path.sep)) return res.status(403).end();
        res.set('Cache-Control', 'private, no-store');
        res.sendFile(abs);
    } catch (err) { next(err); }
});

app.get('/admin/beneficiarios', requireAdmin, async (req, res, next) => {
    try {
        const page = Math.max(1, parseInt(req.query.page, 10) || 1);
        const limit = 15;
        const query = {};
        const allowed = ['pending', 'rejected', 'waiting', 'active', 'completed', 'retirado'];
        if (allowed.includes(req.query.estado)) query.status = req.query.estado;
        if (req.query.q) query.displayName = new RegExp(escapeRegex(cleanText(req.query.q, 80)), 'i');
        const total = await Beneficiary.countDocuments(query);
        const items = await Beneficiary.find(query).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit);
        res.render('admin/beneficiarios', {
            title: 'Beneficiarios',
            items,
            page,
            totalPages: Math.max(1, Math.ceil(total / limit)),
            query: req.query
        });
    } catch (err) { next(err); }
});

app.get('/admin/beneficiarios/:id', requireAdmin, async (req, res, next) => {
    try {
        if (!mongoose.isValidObjectId(req.params.id)) return res.redirect('/admin/beneficiarios');
        const person = await Beneficiary.findById(req.params.id);
        if (!person) return res.redirect('/admin/beneficiarios');
        await assignSlug(person);
        const [enrollment, donations, cancellation, refund] = await Promise.all([
            Enrollment.findOne({ beneficiaryId: person._id }),
            Donation.find({ beneficiaryId: person._id }).sort({ createdAt: -1 }),
            Cancellation.findOne({ beneficiaryId: person._id }),
            Refund.findOne({ beneficiaryId: person._id })
        ]);
        res.render('admin/beneficiario', {
            title: person.displayName,
            person,
            enrollment,
            donations,
            cancellation,
            refund,
            progress: progressOf(person)
        });
    } catch (err) { next(err); }
});

app.post('/admin/beneficiarios/:id', requireAdmin, (req, res, next) => {
    upload.single('reference')(req, res, (err) => {
        if (!err) return next();
        setFlash(req, 'error', uploadErrorMessage(err));
        res.redirect(safeBack(req));
    });
}, async (req, res, next) => {
    try {
        const person = await Beneficiary.findById(req.params.id);
        if (!person) throw expose('No encontramos a esa persona.');
        const displayName = cleanText(req.body.displayName, 80);
        const mangoAlias = cleanAlias(req.body.mangoAlias);
        const debtAmount = parseGs(req.body.debtAmount);
        const contactPhone = cleanPhone(req.body.contactPhone);
        if (displayName.length < 3) throw expose('El nombre es demasiado corto.');
        if (!mangoAlias) throw expose('El alias de Mango no es válido.');
        if (!Number.isInteger(debtAmount) || debtAmount < MIN_MONEY || debtAmount > MAX_DEBT) throw expose('La meta no es válida.');
        if (contactPhone === null) throw expose('El teléfono no es válido.');
        person.displayName = displayName;
        person.mangoAlias = mangoAlias;
        person.debtAmount = debtAmount;
        person.contactPhone = contactPhone || '';
        person.adminNotes = cleanText(req.body.adminNotes, 800);
        person.story = cleanMultiline(req.body.story, 2000);
        person.referenceImagePublic = req.body.referenceImagePublic === '1';
        person.listed = req.body.listed === '1';
        if (req.file) person.referenceImageUrl = storedFile(req.file);
        await person.save();
        await audit(req.user, 'actualizar_beneficiario', `Meta ${formatGs(debtAmount)} para ${displayName}.`, person._id);
        setFlash(req, 'success', 'Datos actualizados.');
        res.redirect(`/admin/beneficiarios/${person._id}`);
    } catch (err) {
        if (err.expose) {
            setFlash(req, 'error', err.message);
            return res.redirect(safeBack(req));
        }
        next(err);
    }
});

app.post('/admin/beneficiarios/:id/visibilidad', requireAdmin, async (req, res, next) => {
    try {
        if (!mongoose.isValidObjectId(req.params.id)) throw expose('No encontramos a esa persona.', 404);
        const person = await Beneficiary.findById(req.params.id);
        if (!person) throw expose('No encontramos a esa persona.', 404);
        person.listed = req.body.listed === '1';
        await person.save();
        await audit(
            req.user,
            person.listed ? 'mostrar_marketplace' : 'ocultar_marketplace',
            person.listed ? 'La deuda quedó visible en el marketplace.' : 'La deuda quedó oculta del marketplace.',
            person._id
        );
        setFlash(req, 'success', person.listed ? 'La deuda se muestra en el marketplace.' : 'La deuda quedó oculta. Nadie la ve en el sitio público.');
        res.redirect(safeBack(req));
    } catch (err) {
        if (err.expose) {
            setFlash(req, 'error', err.message);
            return res.redirect(safeBack(req));
        }
        next(err);
    }
});

app.post('/admin/beneficiarios/:id/retirar', requireAdmin, async (req, res, next) => {
    try {
        const reason = cleanText(req.body.reason, 400);
        if (reason.length < 5) throw expose('Escribí por qué sale de la lista.');
        await withOptionalTransaction(async (session) => {
            const person = await bind(Beneficiary.findById(req.params.id), session);
            if (!person || !['waiting', 'active'].includes(person.status)) throw expose('Esa persona no está en la fila.');
            const wasActive = person.status === 'active';
            person.status = 'retirado';
            person.listed = false;
            person.rejectionReason = reason;
            await person.save(saveOptions(session));
            if (wasActive) await promoteNext(session);
            await audit(req.user, 'retirar_beneficiario', reason, person._id, session);
        });
        setFlash(req, 'success', 'La persona salió de la lista y quedó oculta del marketplace.');
        res.redirect('/admin/beneficiarios');
    } catch (err) {
        if (err.expose) {
            setFlash(req, 'error', err.message);
            return res.redirect(safeBack(req));
        }
        next(err);
    }
});

app.get('/admin/donaciones', requireAdmin, async (req, res, next) => {
    try {
        const [pending, recent, people] = await Promise.all([
            Donation.find({ status: 'Pendiente' }).sort({ createdAt: 1 }).populate('beneficiaryId', 'displayName queueNumber'),
            Donation.find({ status: { $ne: 'Pendiente' } }).sort({ createdAt: -1 }).limit(20).populate('beneficiaryId', 'displayName queueNumber'),
            Beneficiary.find({ status: { $in: ['active', 'waiting', 'completed'] } }).sort({ queueNumber: 1 })
        ]);
        res.render('admin/donaciones', { title: 'Donaciones', pending, recent, people });
    } catch (err) { next(err); }
});

app.post('/admin/donaciones/:id/revisar', requireAdmin, async (req, res, next) => {
    try {
        const status = req.body.status === 'Aprobado' ? 'Aprobado' : (req.body.status === 'Rechazado' ? 'Rechazado' : '');
        if (!status) throw expose('Elegí aprobar o rechazar.');
        await withOptionalTransaction(async (session) => {
            const donation = await Donation.findOneAndUpdate(
                { _id: req.params.id, status: 'Pendiente' },
                { status, reviewedAt: new Date(), reviewedBy: req.user._id, reviewNote: cleanText(req.body.reviewNote, 300) },
                { new: true, ...(session ? { session } : {}) }
            );
            if (!donation) throw expose('Ese aporte ya fue revisado.');
            if (status === 'Aprobado') {
                await Beneficiary.updateOne(
                    { _id: donation.beneficiaryId },
                    { $inc: { donationsRaised: donation.amount } },
                    saveOptions(session) || {}
                );
            }
            await audit(req.user, status === 'Aprobado' ? 'aprobar_donacion' : 'rechazar_donacion', `${formatGs(donation.amount)}`, donation.beneficiaryId, session);
        });
        setFlash(req, 'success', status === 'Aprobado' ? 'Aporte confirmado y sumado a la meta.' : 'Aporte rechazado. No suma a la meta.');
        res.redirect('/admin/donaciones');
    } catch (err) {
        if (err.expose) {
            setFlash(req, 'error', err.message);
            return res.redirect('/admin/donaciones');
        }
        next(err);
    }
});

app.post('/admin/donaciones', requireAdmin, (req, res, next) => {
    upload.single('proof')(req, res, (err) => {
        if (!err) return next();
        setFlash(req, 'error', uploadErrorMessage(err));
        res.redirect('/admin/donaciones');
    });
}, async (req, res, next) => {
    try {
        const amount = parseGs(req.body.amount);
        if (!Number.isInteger(amount) || amount < MIN_MONEY || amount > MAX_DONATION) throw expose('El monto del aporte no es válido.');
        const person = await Beneficiary.findById(req.body.beneficiaryId);
        if (!person || !['active', 'waiting', 'completed'].includes(person.status)) throw expose('Elegí una persona de la lista.');
        const note = cleanText(req.body.reviewNote, 300);
        if (!req.file && note.length < 5) throw expose('Subí el comprobante o escribí cómo verificaste el aporte.');
        const approveNow = req.body.status !== 'Pendiente';
        await withOptionalTransaction(async (session) => {
            const donation = new Donation({
                beneficiaryId: person._id,
                amount,
                proofImageUrl: storedFile(req.file),
                donorLabel: cleanText(req.body.donorLabel, 40),
                message: '',
                status: approveNow ? 'Aprobado' : 'Pendiente',
                source: 'admin',
                reviewedBy: approveNow ? req.user._id : undefined,
                reviewedAt: approveNow ? new Date() : undefined,
                reviewNote: note
            });
            await donation.save(saveOptions(session));
            if (approveNow) {
                await Beneficiary.updateOne({ _id: person._id }, { $inc: { donationsRaised: amount } }, saveOptions(session) || {});
            }
            await audit(req.user, 'registrar_donacion', `${formatGs(amount)} a #${formatQueue(person.queueNumber)} (${approveNow ? 'confirmado' : 'pendiente'}).`, person._id, session);
        });
        setFlash(req, 'success', approveNow ? 'Aporte registrado y sumado a la meta.' : 'Aporte cargado como pendiente.');
        res.redirect('/admin/donaciones');
    } catch (err) {
        if (err.expose) {
            setFlash(req, 'error', err.message);
            return res.redirect('/admin/donaciones');
        }
        next(err);
    }
});

app.get('/admin/cancelaciones', requireAdmin, async (req, res, next) => {
    try {
        const [active, history] = await Promise.all([
            Beneficiary.findOne({ status: 'active' }),
            Cancellation.find().sort({ createdAt: -1 }).limit(30).populate('beneficiaryId', 'displayName queueNumber')
        ]);
        res.render('admin/cancelaciones', { title: 'Cancelaciones', active, progress: progressOf(active), history });
    } catch (err) { next(err); }
});

app.post('/admin/cancelaciones', requireAdmin, async (req, res, next) => {
    try {
        const paymentMade = parseGs(req.body.paymentMade);
        if (!Number.isInteger(paymentMade) || paymentMade < 0) throw expose('Indicá el pago realizado, en guaraníes.');
        const verified = req.body.reintegroVerificado === 'si';
        let refundReceived = null;
        if (verified) {
            refundReceived = parseGs(req.body.reintegroRecibido || '0');
            if (!Number.isInteger(refundReceived) || refundReceived < 0) {
                throw expose('Indicá el reintegro que realmente llegó. Si no llegó nada, escribí 0.');
            }
        }
        const notes = cleanText(req.body.notes, 500);
        await withOptionalTransaction(async (session) => {
            const person = await bind(Beneficiary.findById(req.body.beneficiaryId), session);
            if (!person || person.status !== 'active') throw expose('Solo se puede cancelar la deuda de quien está en turno.');
            const already = await bind(Cancellation.findOne({ beneficiaryId: person._id }), session);
            if (already) throw expose('Esta deuda ya tiene una cancelación registrada.');
            const progress = progressOf(person);
            if (!progress.reached && req.body.confirmarSinMeta !== 'si') {
                throw expose('La meta todavía no se alcanzó. Marcá la confirmación si igual querés registrar la cancelación.');
            }
            const cancellation = new Cancellation({
                beneficiaryId: person._id,
                queueNumber: person.queueNumber,
                debtAmount: person.debtAmount,
                donationsRaised: person.donationsRaised,
                solidarityReceived: person.solidarityReceived,
                paymentMade,
                notes,
                registeredBy: req.user._id
            });
            await cancellation.save(saveOptions(session));
            person.status = 'completed';
            person.completedAt = new Date();
            await person.save(saveOptions(session));
            await audit(req.user, 'cancelar_deuda', `Pago registrado: ${formatGs(paymentMade)}.`, person._id, session);
            const promoted = await promoteNext(session);
            if (verified) {
                await recordRefund({
                    beneficiary: person,
                    cancellation,
                    amountReceived: refundReceived,
                    admin: req.user,
                    notes,
                    session
                });
                const receiver = promoted || await nextInLine(session);
                if (receiver) await allocatePendingSolidarity(receiver, session);
            }
        });
        setFlash(req, 'success', verified
            ? 'Cancelación y reintegro registrados. El 50% verificado quedó para la siguiente persona, o en el fondo si todavía no hay nadie.'
            : 'Cancelación registrada. El reintegro queda pendiente hasta que lo verifiques.');
        res.redirect('/admin/cancelaciones');
    } catch (err) {
        if (err.expose) {
            setFlash(req, 'error', err.message);
            return res.redirect('/admin/cancelaciones');
        }
        next(err);
    }
});

app.get('/admin/reintegros', requireAdmin, async (req, res, next) => {
    try {
        const [completed, refunds] = await Promise.all([
            Beneficiary.find({ status: 'completed' }).sort({ completedAt: -1 }),
            Refund.find().sort({ createdAt: -1 }).limit(40).populate('beneficiaryId', 'displayName queueNumber').populate('allocatedToId', 'displayName queueNumber')
        ]);
        const refunded = new Set(refunds.map((r) => String(r.beneficiaryId?._id || r.beneficiaryId)));
        const pendingPeople = [];
        for (const person of completed) {
            if (refunded.has(String(person._id))) continue;
            const cancellation = await Cancellation.findOne({ beneficiaryId: person._id });
            if (cancellation) pendingPeople.push({ person, cancellation });
        }
        res.render('admin/reintegros', { title: 'Reintegros', pendingPeople, refunds });
    } catch (err) { next(err); }
});

app.post('/admin/reintegros', requireAdmin, async (req, res, next) => {
    try {
        const amountReceived = parseGs(req.body.reintegroRecibido || '0');
        if (!Number.isInteger(amountReceived) || amountReceived < 0) throw expose('Indicá el reintegro efectivamente recibido.');
        const notes = cleanText(req.body.notes, 500);
        await withOptionalTransaction(async (session) => {
            const person = await bind(Beneficiary.findById(req.body.beneficiaryId), session);
            if (!person || person.status !== 'completed') throw expose('El reintegro se registra después de cancelar la deuda.');
            const cancellation = await bind(Cancellation.findOne({ beneficiaryId: person._id }), session);
            if (!cancellation) throw expose('Primero registrá la cancelación y el pago.');
            await recordRefund({ beneficiary: person, cancellation, amountReceived, admin: req.user, notes, session });
            const receiver = await nextInLine(session);
            if (receiver) await allocatePendingSolidarity(receiver, session);
        });
        setFlash(req, 'success', 'Reintegro verificado. El 50% se destinó a la siguiente persona o quedó en el fondo.');
        res.redirect('/admin/reintegros');
    } catch (err) {
        if (err.expose) {
            setFlash(req, 'error', err.message);
            return res.redirect('/admin/reintegros');
        }
        next(err);
    }
});

app.get('/admin/fondo', requireAdmin, async (req, res, next) => {
    try {
        const [balance, movements, people] = await Promise.all([
            fundBalance(null),
            FundMovement.find().sort({ createdAt: -1 }).limit(80).populate('beneficiaryId', 'displayName queueNumber'),
            Beneficiary.find({ status: { $in: ['active', 'waiting'] } }).sort({ queueNumber: 1 })
        ]);
        res.render('admin/fondo', { title: 'Fondo solidario', balance, movements, people });
    } catch (err) { next(err); }
});

app.post('/admin/fondo/donar', requireAdmin, async (req, res, next) => {
    try {
        const amount = parseGs(req.body.amount);
        if (!Number.isInteger(amount) || amount < 1 || amount > MAX_DONATION) throw expose('Indicá el monto a donar.');
        await withOptionalTransaction(async (session) => {
            const person = await bind(Beneficiary.findOne({ status: 'active' }), session);
            if (!person) throw expose('No hay una persona en turno.');
            const balance = await fundBalance(session);
            if (amount > balance) throw expose('El fondo no tiene saldo suficiente.');
            const donation = new Donation({
                beneficiaryId: person._id,
                amount,
                donorLabel: FUND_DONATION_LABEL,
                status: 'Aprobado',
                source: 'admin',
                reviewedBy: req.user._id,
                reviewedAt: new Date(),
                reviewNote: 'Salida del fondo público hacia la persona en turno.'
            });
            await donation.save(saveOptions(session));
            await Beneficiary.updateOne({ _id: person._id }, { $inc: { donationsRaised: amount } }, saveOptions(session) || {});
            await addMovement({
                kind: 'asignacion',
                amount: -amount,
                beneficiaryId: person._id,
                note: FUND_DONATION_LABEL,
                adminId: req.user._id,
                session
            });
            await audit(req.user, 'donar_fondo', `${formatGs(amount)} del fondo a #${formatQueue(person.queueNumber)}.`, person._id, session);
        });
        setFlash(req, 'success', 'Donación del fondo registrada en la campaña de quien está en turno.');
        res.redirect('/admin/dashboard');
    } catch (err) {
        if (err.expose) {
            setFlash(req, 'error', err.message);
            return res.redirect('/admin/dashboard');
        }
        next(err);
    }
});

app.post('/admin/fondo/asignar', requireAdmin, async (req, res, next) => {
    try {
        const amount = parseGs(req.body.amount);
        if (!Number.isInteger(amount) || amount < 1) throw expose('Indicá un monto para asignar.');
        const note = cleanText(req.body.note, 300) || 'Asignación manual del fondo solidario';
        await withOptionalTransaction(async (session) => {
            const person = await bind(Beneficiary.findById(req.body.beneficiaryId), session);
            if (!person || !['active', 'waiting'].includes(person.status)) throw expose('Elegí a alguien que esté en turno o en espera.');
            const balance = await fundBalance(session);
            if (amount > balance) throw expose('El fondo no tiene saldo suficiente.');
            person.solidarityReceived = (person.solidarityReceived || 0) + amount;
            await person.save(saveOptions(session));
            await addMovement({
                kind: 'asignacion',
                amount: -amount,
                beneficiaryId: person._id,
                note,
                adminId: req.user._id,
                session
            });
            await audit(req.user, 'asignar_fondo', `${formatGs(amount)} a #${formatQueue(person.queueNumber)}.`, person._id, session);
        });
        setFlash(req, 'success', 'Saldo asignado. Cuenta para la meta y queda separado de los aportes directos.');
        res.redirect('/admin/fondo');
    } catch (err) {
        if (err.expose) {
            setFlash(req, 'error', err.message);
            return res.redirect('/admin/fondo');
        }
        next(err);
    }
});

app.post('/admin/fondo/ajuste', requireAdmin, async (req, res, next) => {
    try {
        const amount = parseGs(req.body.amount);
        if (!Number.isInteger(amount) || amount < 1) throw expose('Indicá el monto del ajuste.');
        const signed = req.body.direction === 'salida' ? -amount : amount;
        const note = cleanText(req.body.note, 300);
        if (note.length < 5) throw expose('Escribí por qué se mueve el fondo.');
        await withOptionalTransaction(async (session) => {
            const balance = await fundBalance(session);
            if (balance + signed < 0) throw expose('El fondo no puede quedar en negativo.');
            await addMovement({
                kind: 'ajuste',
                amount: signed,
                note,
                adminId: req.user._id,
                session
            });
            await audit(req.user, 'ajuste_fondo', `${formatGs(signed)} · ${note}`);
        });
        setFlash(req, 'success', 'Ajuste registrado.');
        res.redirect('/admin/fondo');
    } catch (err) {
        if (err.expose) {
            setFlash(req, 'error', err.message);
            return res.redirect('/admin/fondo');
        }
        next(err);
    }
});

app.get('/admin/estadisticas', requireAdmin, async (req, res, next) => {
    try {
        const [stats, months] = await Promise.all([
            collectStats(),
            Donation.aggregate([
                { $match: { status: 'Aprobado' } },
                { $group: {
                    _id: { y: { $year: '$createdAt' }, m: { $month: '$createdAt' } },
                    total: { $sum: '$amount' },
                    count: { $sum: 1 }
                } },
                { $sort: { '_id.y': -1, '_id.m': -1 } },
                { $limit: 6 }
            ])
        ]);
        const max = Math.max(1, ...months.map((m) => m.total));
        res.render('admin/estadisticas', { title: 'Estadísticas', stats, months, max });
    } catch (err) { next(err); }
});

app.get('/admin/configuracion', requireAdmin, (req, res) => {
    res.render('admin/configuracion', { title: 'Configuración' });
});

app.post('/admin/configuracion', requireAdmin, async (req, res, next) => {
    try {
        const enrollmentFee = parseGs(req.body.enrollmentFee);
        if (!Number.isInteger(enrollmentFee) || enrollmentFee < MIN_MONEY || enrollmentFee > 10000000) {
            throw expose('La inscripción tiene que ser desde Gs. 1.000.');
        }
        const communityMangoAlias = cleanAlias(req.body.communityMangoAlias);
        const communityMangoHolder = cleanText(req.body.communityMangoHolder, 80);
        if (req.body.communityMangoAlias && !communityMangoAlias) throw expose('El alias comunitario no es válido.');
        const updateNoticeTitle = cleanText(req.body.updateNoticeTitle, 140);
        const updateNoticeBody = cleanMultiline(req.body.updateNoticeBody, 2500);
        if (updateNoticeTitle.length < 3) throw expose('El título del aviso es demasiado corto.');
        if (updateNoticeBody.length < 10) throw expose('El texto del aviso es demasiado corto.');
        const config = await ensureConfig();
        config.enrollmentFee = enrollmentFee;
        config.communityMangoAlias = communityMangoAlias;
        config.communityMangoHolder = communityMangoHolder;
        config.registrationsOpen = req.body.registrationsOpen === '1';
        config.randomOrder = req.body.randomOrder === '1';
        config.showPublicStats = req.body.showPublicStats === '1';
        config.updateNoticeEnabled = req.body.updateNoticeEnabled === '1';
        config.updateNoticeTitle = updateNoticeTitle;
        config.updateNoticeBody = updateNoticeBody;
        await config.save();
        await audit(req.user, 'actualizar_config', `Inscripción ${formatGs(enrollmentFee)}. Registros ${config.registrationsOpen ? 'abiertos' : 'pausados'}. Aviso ${config.updateNoticeEnabled ? 'activo' : 'oculto'}.`);
        setFlash(req, 'success', 'Configuración guardada.');
        res.redirect('/admin/configuracion');
    } catch (err) {
        if (err.expose) {
            setFlash(req, 'error', err.message);
            return res.redirect('/admin/configuracion');
        }
        next(err);
    }
});

app.get('/:slug', async (req, res, next) => {
    try {
        const slug = String(req.params.slug || '').toLowerCase();
        if (!/^[a-z0-9]{3,40}$/.test(slug) || RESERVED_SLUGS.has(slug)) return next();
        const person = await Beneficiary.findOne({ slug });
        if (!person || !isMarketplaceVisible(person)) return next();
        await renderDebt(req, res, person);
    } catch (err) { next(err); }
});

app.use((req, res) => {
    res.status(404).render('error', { title: 'No encontrada', message: 'No encontramos esa página.' });
});

app.use((err, req, res, next) => {
    console.error(err);
    if (res.headersSent) return next(err);
    const message = err.expose ? err.message : 'Ocurrió un error. Intentá de nuevo en unos minutos.';
    res.status(err.status || 500).render('error', { title: 'Error', message });
});

let resolveReady;
let rejectReady;
const ready = new Promise((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
});

mongoose.connect(MONGO_URI, { serverSelectionTimeoutMS: 10000 })
    .then(async () => {
        console.log(`✅ Conectado a MongoDB, base "${mongoose.connection.name}". Los datos de Dona Paraguay no se modifican.`);
        await ensureCollections();
        await ensureAdmin();
        await ensureConfig();
        resolveReady();
    })
    .catch((err) => {
        console.error('❌ Error de conexión a MongoDB:', err.message);
        rejectReady(err);
    });

if (require.main === module) {
    ready.then(() => {
        app.listen(PORT, () => console.log(`Deuda Mango en el puerto ${PORT}`));
    }).catch(() => process.exit(1));
}

module.exports = {
    app, ready, mongoose, withDatabase, solidaritySplit, shuffle, shuffleSeeded, ensureAdmin, ensureConfig, sessionStore,
    Admin, Beneficiary, Donation, Enrollment, Refund, FundMovement, Cancellation, SiteConfig, ensureCollections
};
