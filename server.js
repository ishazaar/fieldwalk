// Friend Tracker backend for Vercel: Express + Neon Postgres. Clients poll instead of using WebSockets.
const express = require('express');
const path = require('path');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { neon } = require('@neondatabase/serverless');

const sql = neon(process.env.DATABASE_URL || process.env.POSTGRES_URL);
const SECRET = process.env.JWT_SECRET;

// Create tables once per cold start
let ready;
const init = () => ready ||= (async () => {
  await sql`CREATE TABLE IF NOT EXISTS users (id SERIAL PRIMARY KEY, username TEXT UNIQUE NOT NULL, pass TEXT NOT NULL)`;
  await sql`CREATE TABLE IF NOT EXISTS friends (a INT NOT NULL, b INT NOT NULL, status TEXT NOT NULL, PRIMARY KEY (a, b))`;
  await sql`CREATE TABLE IF NOT EXISTS locations (user_id INT PRIMARY KEY, lat DOUBLE PRECISION, lng DOUBLE PRECISION,
    acc DOUBLE PRECISION, speed DOUBLE PRECISION, battery DOUBLE PRECISION, t BIGINT)`;
})().catch(e => { ready = null; throw e; });

const app = express();
app.use(express.json());
app.use('/api', async (req, res, next) => {
  if (!SECRET) return res.status(500).json({ error: 'Server missing JWT_SECRET' });
  try { await init(); next(); } catch (e) { console.error(e); res.status(500).json({ error: 'Database not connected' }); }
});

const sign = u => jwt.sign({ id: u.id, username: u.username }, SECRET, { expiresIn: '30d' });
const validName = s => typeof s === 'string' && /^[a-zA-Z0-9_]{3,20}$/.test(s);
const auth = (req, res, next) => {
  try { req.user = jwt.verify((req.headers.authorization || '').replace('Bearer ', ''), SECRET); next(); }
  catch { res.status(401).json({ error: 'Please log in again' }); }
};
const wrap = fn => (req, res) => fn(req, res).catch(e => { console.error(e); res.status(500).json({ error: 'Server error' }); });

app.post('/api/register', wrap(async (req, res) => {
  const { username, password } = req.body || {};
  if (!validName(username)) return res.status(400).json({ error: 'Username: 3–20 letters, numbers or _' });
  if (typeof password !== 'string' || password.length < 6) return res.status(400).json({ error: 'Password needs 6+ characters' });
  try {
    const [u] = await sql`INSERT INTO users (username, pass) VALUES (${username}, ${bcrypt.hashSync(password, 10)}) RETURNING id, username`;
    res.json({ token: sign(u) });
  } catch (e) {
    if (e.code === '23505') return res.status(409).json({ error: 'Username already taken' });
    throw e;
  }
}));

app.post('/api/login', wrap(async (req, res) => {
  const [u] = await sql`SELECT * FROM users WHERE username = ${req.body?.username || ''}`;
  if (!u || !bcrypt.compareSync(req.body.password || '', u.pass)) return res.status(401).json({ error: 'Wrong username or password' });
  res.json({ token: sign(u) });
}));

// Everything the app needs in one call (polled every few seconds)
app.get('/api/friends', auth, wrap(async (req, res) => {
  const uid = req.user.id;
  const rows = await sql`
    SELECT u.id, u.username, l.lat, l.lng, l.acc, l.speed, l.battery, l.t
    FROM friends f
    JOIN users u ON u.id = CASE WHEN f.a = ${uid} THEN f.b ELSE f.a END
    LEFT JOIN locations l ON l.user_id = u.id
    WHERE (f.a = ${uid} OR f.b = ${uid}) AND f.status = 'accepted'`;
  const friends = rows.map(r => ({ id: r.id, username: r.username,
    loc: r.lat == null ? null : { lat: r.lat, lng: r.lng, acc: r.acc, speed: r.speed, battery: r.battery, t: Number(r.t) } }));
  const incoming = await sql`SELECT u.id, u.username FROM friends f JOIN users u ON u.id = f.a WHERE f.b = ${uid} AND f.status = 'pending'`;
  const outgoing = await sql`SELECT u.id, u.username FROM friends f JOIN users u ON u.id = f.b WHERE f.a = ${uid} AND f.status = 'pending'`;
  res.json({ me: req.user, friends, incoming, outgoing });
}));

app.post('/api/location', auth, wrap(async (req, res) => {
  const d = req.body || {};
  if (!Number.isFinite(d.lat) || !Number.isFinite(d.lng) || Math.abs(d.lat) > 90 || Math.abs(d.lng) > 180)
    return res.status(400).json({ error: 'Bad location' });
  const acc = Number(d.acc) || 0, speed = Math.max(0, Number(d.speed) || 0);
  const battery = Number.isFinite(d.battery) ? d.battery : null, t = Date.now();
  await sql`INSERT INTO locations VALUES (${req.user.id}, ${d.lat}, ${d.lng}, ${acc}, ${speed}, ${battery}, ${t})
    ON CONFLICT (user_id) DO UPDATE SET lat = EXCLUDED.lat, lng = EXCLUDED.lng, acc = EXCLUDED.acc,
    speed = EXCLUDED.speed, battery = EXCLUDED.battery, t = EXCLUDED.t`;
  res.json({ ok: true });
}));

app.post('/api/pause', auth, wrap(async (req, res) => {
  await sql`DELETE FROM locations WHERE user_id = ${req.user.id}`;
  res.json({ ok: true });
}));

app.post('/api/friends/request', auth, wrap(async (req, res) => {
  const [target] = await sql`SELECT id FROM users WHERE username = ${req.body?.username || ''}`;
  if (!target) return res.status(404).json({ error: 'No user with that name' });
  if (target.id === req.user.id) return res.status(400).json({ error: "You can't add yourself" });
  const [existing] = await sql`SELECT 1 FROM friends WHERE (a = ${req.user.id} AND b = ${target.id}) OR (a = ${target.id} AND b = ${req.user.id})`;
  if (existing) return res.status(409).json({ error: 'Request already exists' });
  await sql`INSERT INTO friends (a, b, status) VALUES (${req.user.id}, ${target.id}, 'pending')`;
  res.json({ ok: true });
}));

app.post('/api/friends/accept', auth, wrap(async (req, res) => {
  const r = await sql`UPDATE friends SET status = 'accepted' WHERE a = ${Number(req.body?.id)} AND b = ${req.user.id} AND status = 'pending' RETURNING a`;
  if (!r.length) return res.status(404).json({ error: 'Request not found' });
  res.json({ ok: true });
}));

app.delete('/api/friends/:id', auth, wrap(async (req, res) => {
  const other = Number(req.params.id);
  await sql`DELETE FROM friends WHERE (a = ${req.user.id} AND b = ${other}) OR (a = ${other} AND b = ${req.user.id})`;
  res.json({ ok: true });
}));

// Serve the app's page
app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

