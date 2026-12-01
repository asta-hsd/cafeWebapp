// Café-Webapp: SumUp-Verkäufe -> Bestellungen -> Bestellungen-Ansicht -> Abhol-Ansicht
// Keine Abhängigkeiten, nur Node >= 20.6.
import http from 'node:http'
import { promises as fs, readFileSync } from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const ROOT = path.dirname(fileURLToPath(import.meta.url))
const PUBLIC = path.join(ROOT, 'public')
const DATA = path.resolve(process.env.DATA_DIR || path.join(ROOT, 'data'))
const FILE = path.join(DATA, 'state.json')
const PORT = Number(process.env.PORT) || 3000
const MAX_PICKUP = Number(process.env.MAX_PICKUP_TIME) || 180 // Sekunden, Startwert (in den Einstellungen auf /next änderbar)
const PICKUP_MIN = 30, PICKUP_MAX = 30 * 60 // erlaubter Bereich der Abholzeit in Sekunden
const TOGO_MODIFIER = /pfand/i // Modifier, der "ToGo" bedeutet (z. B. "Recup-Becherpfand"): kein Text im Label, dafür ToGo-Icon
// Nur Artikel dieser SumUp-Kategorie kommen ins System (Groß-/Kleinschreibung egal)
const ITEM_CATEGORY = (process.env.ITEM_CATEGORY || 'Freiraum Café').trim().toLowerCase()

process.on('unhandledRejection', e => console.log('[error]', e?.message || e))

const NAMES = JSON.parse(readFileSync(path.join(ROOT, 'names.json'), 'utf8'))

// ---------- Zustand ----------
// order = { id, saleId, name, createdAt, readyAt|null, items: [{ label, togo, done }] }
let orders = []
let maxPickup = MAX_PICKUP // wie lange eine fertige Bestellung rechts auf dem Abholscreen steht (Sekunden)
let nextName = null // Name, den die nächste eingehende Bestellung bekommt (wird auf dem /next-Screen angezeigt)
let lastPoll = 0 // Zeitpunkt des letzten erfolgreichen SumUp-Polls (für Nachholen nach Ausfall)
let lastSaved = 0
let seen = [] // bereits verarbeitete SumUp-Sale-IDs (damit nach Abholung nichts neu angelegt wird)
let saveTimer
let writeQueue = Promise.resolve()

async function load() {
	await fs.mkdir(DATA, { recursive: true })
	try {
		({ orders, seen, nextName, lastPoll = 0, maxPickup = MAX_PICKUP } = JSON.parse(await fs.readFile(FILE, 'utf8')))
	} catch (e) {
		if (e.code !== 'ENOENT') { // Datei vorhanden, aber kaputt: nicht überschreiben, sondern sichern
			console.log('[load] state.json unlesbar, Kopie unter state.broken.json:', e.message)
			await fs.copyFile(FILE, path.join(DATA, 'state.broken.json')).catch(() => {})
		}
	}
	if (!nextName || orders.some(o => o.name === nextName)) nextName = freeName()
}
function save() {
	clearTimeout(saveTimer)
	saveTimer = setTimeout(() => {
		seen = seen.slice(-500)
		lastSaved = Date.now()
		const data = JSON.stringify({ orders, seen, nextName, lastPoll, maxPickup })
		// erst in Temp-Datei schreiben, dann umbenennen: state.json ist nie halb geschrieben
		writeQueue = writeQueue
			.then(() => fs.writeFile(FILE + '.tmp', data))
			.then(() => fs.rename(FILE + '.tmp', FILE))
			.catch(e => console.log('[save]', e.message))
	}, 200)
}

// zufälliger Name, der gerade von keiner aktiven Bestellung (und nicht als nächster Name) vergeben ist
function freeName() {
	const used = new Set(orders.map(o => o.name))
	if (nextName) used.add(nextName)
	const free = NAMES.filter(n => !used.has(n))
	if (free.length) return free[Math.floor(Math.random() * free.length)]
	// Liste aufgebraucht: "Loki 2", "Loki 3", ...
	for (let k = 2; ; k++) {
		const f = NAMES.map(n => `${n} ${k}`).filter(n => !used.has(n))
		if (f.length) return f[Math.floor(Math.random() * f.length)]
	}
}

function addOrder(labels, saleId = null) {
	const name = nextName || freeName()
	nextName = null // sonst würde freeName() den eben vergebenen Namen für gesperrt halten
	const order = { id: randomUUID(), saleId, name, createdAt: Date.now(), readyAt: null, items: labels.map(l => ({ label: l.label ?? l, togo: !!l.togo, done: false })) }
	orders.push(order)
	nextName = freeName() // direkt den neuen nächsten Namen festlegen
	if (saleId) seen.push(saleId)
	save(); broadcast()
	console.log('[order]', order.name, '->', labels.map(l => (l.label ?? l) + (l.togo ? ' [ToGo]' : '')).join(', '))
	return order
}

function toggle(id, i) {
	const o = orders.find(o => o.id === id)
	if (!o?.items[i]) return
	o.items[i].done = !o.items[i].done
	o.readyAt = o.items.every(it => it.done) ? (o.readyAt || Date.now()) : null
	save(); broadcast()
}

// löscht die übergebenen offenen Bestellungen (nur die, die zum Zeitpunkt der Bestätigung angezeigt wurden)
function clearOpen(ids) {
	if (!Array.isArray(ids)) return
	orders = orders.filter(o => o.readyAt || !ids.includes(o.id))
	save(); broadcast()
}

// Abholzeit ändern (gilt sofort, auch für schon fertige Bestellungen)
function setPickupTime(seconds) {
	const s = Math.round(Number(seconds))
	if (!Number.isFinite(s)) return
	maxPickup = Math.min(PICKUP_MAX, Math.max(PICKUP_MIN, s))
	save(); broadcast()
	console.log('[settings] Abholzeit:', maxPickup, 's')
}

function pickup(id) {
	orders = orders.filter(o => o.id !== id)
	save(); broadcast()
}

// ---------- Live-Updates (Server-Sent Events) ----------
const clients = new Set()
const view = () => ({ now: Date.now(), maxPickup, pickupMin: PICKUP_MIN, pickupMax: PICKUP_MAX, nextName, orders })
function broadcast() {
	const msg = `data: ${JSON.stringify(view())}\n\n`
	for (const res of clients) res.write(msg)
}
// Lebenszeichen: die Seiten merken daran, wenn die Verbindung still abgerissen ist
setInterval(() => { for (const res of clients) res.write('event: ping\ndata: 1\n\n') }, 15000)

// zu lange liegen gelassene Abholungen automatisch entfernen
setInterval(() => {
	const stale = orders.filter(o => o.readyAt && Date.now() - o.readyAt > maxPickup * 1000)
	if (stale.length) { orders = orders.filter(o => !stale.includes(o)); save(); broadcast() }
}, 5000)

// ---------- SumUp ----------
const apiKey = process.env.SUMUP_API_KEY
const merchant = process.env.SUMUP_MERCHANT_CODE
const sumupResponseFile = process.env.SUMUP_RESPONSE_FILE

// Artikelname plus Modifier (z. B. "Cappuccino (Hafermilch)"); ToGo-Modifier (Pfand) werden nicht ins Label geschrieben, sondern setzen togo
function orderItem(item) {
	const mods = (item.modifiers || []).map(m => m.name).filter(Boolean)
	const shown = mods.filter(n => !TOGO_MODIFIER.test(n))
	return { label: item.name + (shown.length ? ` (${shown.join(', ')})` : ''), togo: item.togo === true || mods.some(n => TOGO_MODIFIER.test(n)) }
}

// Artikel gehört zur Kategorie ITEM_CATEGORY (sale.items[].categories[].name)
const isInCategory = item => (item.categories || []).some(c => c.name?.trim().toLowerCase() === ITEM_CATEGORY)

// Zusätzlich dürfen nur Artikel durch, deren Name in ITEMS_FILE steht (JSON-Liste, z. B. ["Cappuccino", "Espresso"]).
// Die Datei wird bei Änderung automatisch neu eingelesen. Fehlt sie, wird nur nach Kategorie gefiltert.
const ITEMS_FILE = path.resolve(ROOT, process.env.ITEMS_FILE || 'artikel.json')
const normName = s => String(s ?? '').trim().toLowerCase()
let allowedNames = null // null = kein Namensfilter, sonst Set der erlaubten Namen
let allowedMtime = 0
const unknownNames = new Set() // Namen, die schon gemeldet wurden (Log nur einmal)

async function loadAllowedNames() {
	let mtimeMs
	try {
		mtimeMs = (await fs.stat(ITEMS_FILE)).mtimeMs
		if (mtimeMs === allowedMtime) return
		allowedMtime = mtimeMs
		const list = JSON.parse(await fs.readFile(ITEMS_FILE, 'utf8'))
		if (!Array.isArray(list)) throw new Error('erwartet eine Liste von Artikelnamen')
		allowedNames = new Set(list.map(normName))
		unknownNames.clear()
		console.log(`[artikel] ${allowedNames.size} Artikel aus ${path.basename(ITEMS_FILE)} geladen`)
	} catch (e) {
		if (e.code === 'ENOENT') {
			if (allowedNames !== null || !loadAllowedNames.warned) console.log(`[artikel] ${ITEMS_FILE} nicht gefunden -> nur Kategorie-Filter`)
			allowedNames = null; allowedMtime = 0; loadAllowedNames.warned = true
			return
		}
		// Datei kaputt: alte Liste behalten; gab es noch keine, lieber nichts durchlassen als alles
		if (allowedNames === null) allowedNames = new Set()
		console.log(`[artikel] ${path.basename(ITEMS_FILE)} fehlerhaft, bisherige Liste bleibt aktiv:`, e.message)
	}
}

function isWanted(item) {
	if (item.type === 'FEE' || !isInCategory(item)) return false
	if (allowedNames === null || allowedNames.has(normName(item.name))) return true
	if (!unknownNames.has(item.name)) { unknownNames.add(item.name); console.log(`[artikel] "${item.name}" hat die Kategorie, steht aber nicht in ${path.basename(ITEMS_FILE)} -> ignoriert`) }
	return false
}

// Warum wird ein Artikel nicht übernommen? (null = wird übernommen)
function ignoreReason(item) {
	if (item.type === 'FEE') return 'Gebühr'
	if (!isInCategory(item)) return `Kategorie "${(item.categories || []).map(c => c.name).join(', ') || 'keine'}" statt "${ITEM_CATEGORY}"`
	if (allowedNames !== null && !allowedNames.has(normName(item.name))) return 'steht nicht in artikel.json'
	return null
}

const saleLabels = sale => (sale.items || [])
	.filter(isWanted)
	.flatMap(i => Array(Math.max(1, Math.round(i.quantity || 1))).fill(orderItem(i)))

// Nur Verkäufe aus diesen Verkaufskanälen abfragen (Standard: nur die Kasse/POS), Komma-getrennt
const SALES_CHANNELS = (process.env.SALES_CHANNELS || 'POS').split(',').map(c => c.trim().toUpperCase()).filter(Boolean)
const SALES_URL = () => `https://api.sumup.com/v1.0/merchants/${encodeURIComponent(merchant)}/sales`
const skipped = new Set() // Verkäufe ohne passende Artikel (nur im Speicher), damit sie nicht bei jedem Poll neu geladen werden

async function sumup(url, body) {
	if (sumupResponseFile) {
		const response = JSON.parse(await fs.readFile(sumupResponseFile, 'utf8'))
		const sales = Array.isArray(response) ? response : response.id ? [response] : response.items
		if (!Array.isArray(sales)) throw new Error(`Invalid SumUp response in ${sumupResponseFile}: expected an items array`)
		if (url.endsWith('/search')) return { items: sales }
		const saleId = decodeURIComponent(url.slice(url.lastIndexOf('/') + 1))
		const sale = sales.find(item => item.id === saleId)
		if (!sale) throw new Error(`Sale ${saleId} not found in ${sumupResponseFile}`)
		return sale
	}

	const res = await fetch(url, {
		method: body ? 'POST' : 'GET',
		headers: { Authorization: `Bearer ${apiKey}`, 'User-Agent': 'cafeWebapp', ...(body && { 'Content-Type': 'application/json' }) },
		body: body && JSON.stringify(body),
		signal: AbortSignal.timeout(10000), // hängender Request blockiert den Poller sonst für immer
	})
	if (!res.ok) throw new Error(`${res.status} ${await res.text()}`)
	return res.json()
}

// Hat die Zeile schon Artikel samt Kategorien? Sonst muss der Verkauf einzeln geladen werden.
const hasCategories = sale => Array.isArray(sale.items) && sale.items.every(i => i.type === 'FEE' || 'categories' in i)

const failures = new Map() // Verkauf-ID -> Fehlversuche beim Laden/Verarbeiten

async function pollSumup() {
	if (pollSumup.busy) return // vorheriger Poll läuft noch -> nicht überlappen (sonst doppelte Bestellungen)
	pollSumup.busy = true
	const startedAt = Date.now()
	const since = pollSumup.since
	try {
		await loadAllowedNames()
		// Filter serverseitig: nur abgeschlossene Verkäufe der gewünschten Kanäle seit `since`
		const found = await sumup(`${SALES_URL()}/search`, {
			sales_channels: SALES_CHANNELS,
			sale_statuses: ['CLOSED'],
			start_date: new Date(since).toISOString(),
			pagination_limit: 25,
		})
		const sales = (found.items || []).slice().reverse() // API liefert neueste zuerst -> älteste zuerst abarbeiten
		for (let sale of sales) {
			if ((sale.state && sale.state !== 'CLOSED') || seen.includes(sale.id) || skipped.has(sale.id)) continue
			try { // ein kaputter Verkauf darf die übrigen nicht blockieren
				if (!hasCategories(sale)) sale = await sumup(`${SALES_URL()}/${encodeURIComponent(sale.id)}`)
				if (process.env.DEBUG_SALES === '1') console.log('[sale]', sale.id, JSON.stringify(sale.items))
				const labels = saleLabels(sale)
				const dropped = (sale.items || []).map(i => [i, ignoreReason(i)]).filter(([, r]) => r)
				if (dropped.length) console.log(`[ignoriert] Verkauf ${sale.id.slice(0, 8)}: ${dropped.map(([i, r]) => `"${i.name}" (${r})`).join('; ')} -> ${labels.length ? 'Rest wird übernommen' : 'ganzer Verkauf ignoriert'}`)
				if (labels.length) addOrder(labels, sale.id)
				else { if (skipped.size > 500) skipped.clear(); skipped.add(sale.id) }
			} catch (e) {
				const n = (failures.get(sale.id) || 0) + 1
				failures.set(sale.id, n)
				console.log(`[sumup] Verkauf ${sale.id} (Versuch ${n}/5):`, e.message.slice(0, 200))
				if (n >= 5) { skipped.add(sale.id); console.log('[sumup] Verkauf', sale.id, 'wird übersprungen') }
			}
		}
		lastPoll = startedAt
		if (Date.now() - lastSaved > 60000) save() // Zeitstempel gelegentlich mitspeichern
	} catch (e) {
		console.log('[sumup]', e.message.slice(0, 300))
	} finally {
		pollSumup.busy = false
	}
}

// ---------- Abholscreen auf dem Server-PC öffnen (Firefox im Kiosk-Modus) ----------
const FIREFOX = process.env.FIREFOX_PATH || (process.platform === 'win32' ? 'C:\\Program Files\\Mozilla Firefox\\firefox.exe' : 'firefox')
const PICKUP_MONITOR = process.env.PICKUP_MONITOR || '1' // Nummer des Monitors für --kiosk-monitor (ausprobieren: 0, 1, 2 ...)
const PICKUP_PROFILE = path.join(DATA, 'firefox-pickup') // eigenes Profil, damit sich das nicht mit dem normalen Firefox in die Quere kommt
const PICKUP_PREFS = [ // keine Willkommens-/Standardbrowser-Dialoge, keine Absturz-Wiederherstellung (Firefox wird beim Schließen beendet)
	['browser.shell.checkDefaultBrowser', false],
	['browser.sessionstore.resume_from_crash', false],
	['browser.startup.homepage_override.mstone', 'ignore'],
	['startup.homepage_welcome_url', ''],
	['startup.homepage_welcome_url.additional', ''],
	['browser.aboutwelcome.enabled', false],
	['datareporting.policy.dataSubmissionPolicyBypassNotification', true],
	['browser.disableResetPrompt', true],
].map(([k, v]) => `user_pref(${JSON.stringify(k)}, ${JSON.stringify(v)});`).join('\n')

// beendet alle Firefox-Prozesse, die mit dem Abhol-Profil laufen (der normale Firefox bleibt unberührt)
function closePickupScreen() {
	return new Promise(resolve => {
		const [cmd, args] = process.platform === 'win32'
			? ['powershell', ['-NoProfile', '-NonInteractive', '-Command',
				"Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'firefox.exe' -and $_.CommandLine -and $_.CommandLine.Contains($env:PICKUP_PROFILE) } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"]]
			: ['pkill', ['-f', PICKUP_PROFILE]]
		const p = spawn(cmd, args, { windowsHide: true, stdio: 'ignore', env: { ...process.env, PICKUP_PROFILE } })
		p.on('error', e => { console.log('[pickup-screen] Schließen fehlgeschlagen:', e.message); resolve() })
		p.on('close', () => setTimeout(resolve, 700)) // kurz warten, bis das Profil wieder frei ist
	})
}

// startet (bzw. ersetzt) den Abholscreen im Vollbild auf dem gewählten Monitor
async function openPickupScreen() {
	await closePickupScreen()
	await fs.mkdir(PICKUP_PROFILE, { recursive: true })
	await fs.writeFile(path.join(PICKUP_PROFILE, 'user.js'), PICKUP_PREFS)
	const p = spawn(FIREFOX, ['--new-instance', '--profile', PICKUP_PROFILE, '--kiosk', '--kiosk-monitor', PICKUP_MONITOR, `http://localhost:${PORT}/pickup`], { stdio: 'ignore', detached: true })
	p.on('error', e => console.log('[pickup-screen] Firefox konnte nicht gestartet werden:', e.message, '-> FIREFOX_PATH prüfen'))
	p.unref()
	console.log('[pickup-screen] geöffnet auf Monitor', PICKUP_MONITOR)
}

// ---------- HTTP ----------
const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.mp3': 'audio/mpeg', '.ttf': 'font/ttf', '.ico': 'image/x-icon' }
const PAGES = { '/': 'index.html', '/bestellungen': 'bestellungen.html', '/pickup': 'pickup.html', '/next': 'next.html' }

const readJson = req => new Promise(resolve => {
	let b = ''
	req.on('data', c => (b += c))
	req.on('end', () => { try { resolve(JSON.parse(b || '{}')) } catch { resolve({}) } })
})

async function handle(req, res) {
	const url = new URL(req.url, 'http://x')

	if (url.pathname === '/events') {
		res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' })
		res.write(`data: ${JSON.stringify(view())}\n\n`)
		clients.add(res)
		req.on('close', () => clients.delete(res))
		return
	}

	if (req.method === 'POST' && url.pathname.startsWith('/api/')) {
		const b = await readJson(req)
		if (url.pathname === '/api/toggle') toggle(b.id, b.i)
		else if (url.pathname === '/api/pickup') pickup(b.id)
		else if (url.pathname === '/api/clear') clearOpen(b.ids)
		else if (url.pathname === '/api/pickup-time') setPickupTime(b.seconds)
		else if (url.pathname === '/api/pickup-screen') (b.open === false ? closePickupScreen() : openPickupScreen()).catch(e => console.log('[pickup-screen]', e.message))
		else if (url.pathname === '/api/test' && process.env.ENABLE_TEST === '1') addOrder(b.items || ['Testkaffee'])
		else { res.writeHead(404); return res.end() }
		res.writeHead(200, { 'Content-Type': 'application/json' })
		return res.end('{"ok":true}')
	}

	const file = PAGES[url.pathname] || decodeURIComponent(url.pathname).slice(1)
	const full = path.join(PUBLIC, file)
	if (!full.startsWith(PUBLIC + path.sep)) { res.writeHead(403); return res.end() }
	try {
		const data = await fs.readFile(full)
		res.writeHead(200, { 'Content-Type': MIME[path.extname(full)] || 'application/octet-stream' })
		res.end(data)
	} catch {
		res.writeHead(404); res.end('Not found')
	}
}

http.createServer((req, res) => {
	handle(req, res).catch(e => { // z. B. kaputte URL (decodeURIComponent) darf den Server nicht beenden
		console.log('[http]', req.url?.slice(0, 100), e.message)
		if (!res.headersSent) res.writeHead(400)
		res.end()
	})
}).listen(PORT, async () => {
	await load()
	console.log(`[server] http://localhost:${PORT}`)
	if (!sumupResponseFile && (!apiKey || !merchant)) return console.log('[sumup] SUMUP_API_KEY / SUMUP_MERCHANT_CODE fehlen -> Poller aus')
	// Nach einem Ausfall nachholen: ab letztem Poll (plus 5 min Puffer), aber höchstens CATCHUP_MINUTES zurück.
	// Schon bekannte Verkäufe filtert `seen` heraus.
	const catchup = (Number(process.env.CATCHUP_MINUTES) || 30) * 60 * 1000
	pollSumup.since = lastPoll ? Math.max(lastPoll - 5 * 60 * 1000, Date.now() - catchup) : Date.now() - 60 * 1000
	pollSumup()
	setInterval(pollSumup, (Number(process.env.SUMUP_POLL_SECONDS) || 5) * 1000)
})
