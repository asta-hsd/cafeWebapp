// gemeinsame Helfer für alle Seiten
const CHECK = '<svg viewBox="0 0 40 28" fill="none"><path d="M4.8 12.9L15.9 24 35.8 4" stroke="#80C587" stroke-width="8" stroke-linecap="round" stroke-linejoin="round"/></svg>'

// To-go-Becher (Linien-Icon, übernimmt die Textfarbe)
const TOGO = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M7 3.5h10l.8 3H6.2z"/><path d="M6.4 6.5L8 21h8l1.6-14.5"/><path d="M6.9 11.5h10.2v5H6.9z" fill="currentColor" fill-opacity=".15"/></svg>'

// Live-Verbindung zum Server. Zeigt ein rotes Banner, solange die Verbindung getrennt ist, und verbindet sich selbst neu.
function connect(onState) {
	const banner = el('div', 'offline', 'Verbindung getrennt – Anzeige evtl. nicht aktuell')
	banner.hidden = true
	document.body.append(banner)

	let es, last = 0
	const open = () => {
		es?.close()
		last = Date.now()
		es = new EventSource('/events')
		es.onopen = () => { banner.hidden = true }
		es.onmessage = e => {
			last = Date.now(); banner.hidden = true
			const s = JSON.parse(e.data)
			s.offset = Date.now() - s.now // Zeitunterschied Server <-> Browser
			onState(s)
		}
		es.addEventListener('ping', () => { last = Date.now(); banner.hidden = true })
		es.onerror = () => {
			banner.hidden = false
			if (es.readyState === EventSource.CLOSED) setTimeout(open, 3000) // Browser gibt auf -> selbst neu verbinden
		}
	}
	open()

	// Verbindung still abgerissen (z. B. WLAN weg)? Der Server pingt alle 15 s.
	setInterval(() => { if (Date.now() - last > 40000) { banner.hidden = false; open() } }, 5000)
}

function api(path, body) {
	return fetch('/api/' + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
}

// kleiner DOM-Helfer (textContent -> kein HTML aus Artikelnamen)
function el(tag, cls, ...kids) {
	const e = document.createElement(tag)
	if (cls) e.className = cls
	for (const k of kids) e.append(k)
	return e
}
