'use client'
import { useEffect, useRef, useState } from 'react'
import * as THREE from 'three'
// @ts-ignore
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls'

const GLOBE_R = 5

function latLngToVec3(lat: number, lng: number, r = GLOBE_R): THREE.Vector3 {
  const phi   = (90 - lat)  * (Math.PI / 180)
  const theta = (lng + 180) * (Math.PI / 180)
  return new THREE.Vector3(
    -r * Math.sin(phi) * Math.cos(theta),
     r * Math.cos(phi),
     r * Math.sin(phi) * Math.sin(theta)
  )
}

function slerp(a: THREE.Vector3, b: THREE.Vector3, t: number): THREE.Vector3 {
  const out = a.clone().lerp(b, t).normalize().multiplyScalar(GLOBE_R + 0.12)
  return out
}

type Waypoint = { time: number; lat: number; lng: number }
type ConvMsg   = { speaker: string; color: string; text: string }
type Meeting   = { citizen_a: string; citizen_b: string; lat: number; lng: number; meeting_time: number; conversation: ConvMsg[] }
type Task      = { text: string; completed: boolean }
type DayData   = { day: number; meetings: Meeting[]; tasks: Record<string, Task[]>; paths: Record<string, Waypoint[]> }
type Citizen   = { name: string; color: string; job: string; home: [number, number] }

export default function Globe() {
  const mountRef   = useRef<HTMLDivElement>(null)
  const stateRef   = useRef<any>({})
  const [simData, setSimData] = useState<{ days: DayData[]; citizens: Citizen[]; homes: Record<string, [number,number]> } | null>(null)
  const [tooltip, setTooltip] = useState<{ citizen: Citizen; tasks: Task[]; lastConv: ConvMsg[] | null; x: number; y: number } | null>(null)
  const [conv, setConv]       = useState<{ msgs: ConvMsg[]; x: number; y: number } | null>(null)
  const [dayIdx, setDayIdx]   = useState(0)
  const [playing, setPlaying] = useState(true)
  const [speed, setSpeed]     = useState(1)
  const [dayT, setDayT]       = useState(0)

  // Load sim data
  useEffect(() => {
    fetch('/sim.json').then(r => r.json()).then(d => setSimData(d))
  }, [])

  // Build Three.js scene
  useEffect(() => {
    if (!simData || !mountRef.current) return
    const el = mountRef.current
    const W = el.clientWidth, H = el.clientHeight

    // Renderer
    const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: false })
    renderer.setPixelRatio(window.devicePixelRatio)
    renderer.setSize(W, H)
    renderer.setClearColor(0x000510)
    el.appendChild(renderer.domElement)

    // Scene / Camera
    const scene  = new THREE.Scene()
    const camera = new THREE.PerspectiveCamera(45, W / H, 0.1, 1000)
    camera.position.set(0, 0, 16)

    // Lighting
    scene.add(new THREE.AmbientLight(0x334466, 2))
    const sun = new THREE.DirectionalLight(0x88aaff, 1.5)
    sun.position.set(20, 10, 20)
    scene.add(sun)

    // Stars
    const starsGeo = new THREE.BufferGeometry()
    const starPos  = new Float32Array(3000)
    for (let i = 0; i < 3000; i++) starPos[i] = (Math.random() - 0.5) * 800
    starsGeo.setAttribute('position', new THREE.BufferAttribute(starPos, 3))
    scene.add(new THREE.Points(starsGeo, new THREE.PointsMaterial({ color: 0xffffff, size: 0.6 })))

    // Globe
    const globe = new THREE.Mesh(
      new THREE.SphereGeometry(GLOBE_R, 64, 64),
      new THREE.MeshPhongMaterial({ color: 0x0a2a50, emissive: 0x051830, shininess: 60, transparent: true, opacity: 0.92 })
    )
    scene.add(globe)

    // Atmosphere
    scene.add(new THREE.Mesh(
      new THREE.SphereGeometry(GLOBE_R * 1.03, 64, 64),
      new THREE.MeshPhongMaterial({ color: 0x1155ff, transparent: true, opacity: 0.06, side: THREE.FrontSide })
    ))

    // Grid lines
    const gridMat = new THREE.LineBasicMaterial({ color: 0x1155cc, transparent: true, opacity: 0.25 })
    for (let lat = -80; lat <= 80; lat += 20) {
      const pts: THREE.Vector3[] = []
      for (let lng = 0; lng <= 360; lng += 3) pts.push(latLngToVec3(lat, lng, GLOBE_R + 0.01))
      scene.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints(pts), gridMat))
    }
    for (let lng = 0; lng < 360; lng += 20) {
      const pts: THREE.Vector3[] = []
      for (let lat = -90; lat <= 90; lat += 3) pts.push(latLngToVec3(lat, lng, GLOBE_R + 0.01))
      scene.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints(pts), gridMat))
    }

    // Citizen markers
    const markers: Record<string, THREE.Mesh> = {}
    const glows:   Record<string, THREE.Mesh> = {}
    simData.citizens.forEach(c => {
      const col = new THREE.Color(c.color)
      const inner = new THREE.Mesh(new THREE.SphereGeometry(0.12, 10, 10), new THREE.MeshBasicMaterial({ color: col }))
      const outer = new THREE.Mesh(new THREE.SphereGeometry(0.18, 10, 10), new THREE.MeshBasicMaterial({ color: col, transparent: true, opacity: 0.4 }))
      inner.add(outer)
      scene.add(inner)
      markers[c.name] = inner
      glows[c.name]   = outer
      const home = simData.homes[c.name] ?? [0, 0]
      inner.position.copy(latLngToVec3(home[0], home[1]))
    })

    // Meeting rings pool
    const ringPool: { mesh: THREE.Mesh; born: number; life: number }[] = []
    function spawnRing(lat: number, lng: number) {
      const ring = new THREE.Mesh(
        new THREE.RingGeometry(0.22, 0.30, 32),
        new THREE.MeshBasicMaterial({ color: 0xf0c040, transparent: true, opacity: 0.9, side: THREE.DoubleSide })
      )
      const pos = latLngToVec3(lat, lng, GLOBE_R + 0.15)
      ring.position.copy(pos)
      ring.lookAt(new THREE.Vector3(0, 0, 0))
      scene.add(ring)
      ringPool.push({ mesh: ring, born: performance.now(), life: 3000 })
    }

    // OrbitControls
    const controls = new OrbitControls(camera, renderer.domElement)
    controls.enableDamping    = true
    controls.dampingFactor    = 0.08
    controls.autoRotate       = true
    controls.autoRotateSpeed  = 0.4
    controls.minDistance      = 8
    controls.maxDistance      = 40
    controls.addEventListener('start', () => { controls.autoRotate = false })
    controls.addEventListener('end',   () => { setTimeout(() => { controls.autoRotate = true }, 3000) })

    // Raycaster for hover
    const raycaster  = new THREE.Raycaster()
    const mouse      = new THREE.Vector2()
    let hoveredName: string | null = null

    function onMouseMove(e: MouseEvent) {
      const rect = renderer.domElement.getBoundingClientRect()
      mouse.x =  ((e.clientX - rect.left)  / rect.width)  * 2 - 1
      mouse.y = -((e.clientY - rect.top)   / rect.height) * 2 + 1
      raycaster.setFromCamera(mouse, camera)
      const meshes = simData.citizens.map(c => markers[c.name]).filter(Boolean)
      const hits   = raycaster.intersectObjects(meshes, false)
      if (hits.length > 0) {
        const name = Object.keys(markers).find(k => markers[k] === hits[0].object)!
        if (name !== hoveredName) {
          hoveredName = name
          const citizen  = simData.citizens.find(c => c.name === name)!
          const dayData  = simData.days[stateRef.current.dayIdx ?? 0]
          const tasks    = dayData?.tasks?.[name] ?? []
          // find last conversation this citizen had
          let lastConv: ConvMsg[] | null = null
          for (let d = stateRef.current.dayIdx; d >= 0; d--) {
            const m = simData.days[d]?.meetings?.find(m => m.citizen_a === name || m.citizen_b === name)
            if (m) { lastConv = m.conversation; break }
          }
          const proj = toScreen(markers[name].position, camera, W, H)
          setTooltip({ citizen, tasks, lastConv, x: proj.x, y: proj.y })
        }
      } else {
        if (hoveredName) { hoveredName = null; setTooltip(null) }
      }
    }
    renderer.domElement.addEventListener('mousemove', onMouseMove)

    stateRef.current = { renderer, scene, camera, controls, markers, glows, ringPool, spawnRing, W, H, dayIdx: 0 }

    // Resize
    function onResize() {
      const W2 = el.clientWidth, H2 = el.clientHeight
      camera.aspect = W2 / H2
      camera.updateProjectionMatrix()
      renderer.setSize(W2, H2)
      stateRef.current.W = W2
      stateRef.current.H = H2
    }
    window.addEventListener('resize', onResize)

    return () => {
      renderer.domElement.removeEventListener('mousemove', onMouseMove)
      window.removeEventListener('resize', onResize)
      renderer.dispose()
      el.removeChild(renderer.domElement)
    }
  }, [simData])

  // Animation loop
  useEffect(() => {
    if (!simData || !stateRef.current.renderer) return
    const s = stateRef.current
    let animId: number
    let lastTime = performance.now()
    const DAY_MS = 8000 / speed

    function animate(now: number) {
      animId = requestAnimationFrame(animate)
      const dt = now - lastTime
      lastTime = now

      // Advance time
      if (s.playing) {
        s.t = (s.t ?? 0) + dt / DAY_MS
        if (s.t >= 1) {
          s.t = 0
          s.dayIdx = (s.dayIdx + 1) % simData.days.length
          setDayIdx(s.dayIdx)
          s.shownMeetings = new Set()
        }
        setDayT(s.t)
      }

      const day  = simData.days[s.dayIdx ?? 0]
      const t    = s.t ?? 0

      // Move citizens
      simData.citizens.forEach(c => {
        const path = day?.paths?.[c.name]
        if (!path || path.length < 2) return
        const marker = s.markers[c.name]
        if (!marker) return

        // Find surrounding waypoints
        let a = path[0], b = path[path.length - 1]
        for (let i = 0; i < path.length - 1; i++) {
          if (t >= path[i].time && t <= path[i + 1].time) {
            a = path[i]; b = path[i + 1]; break
          }
        }
        const seg = b.time > a.time ? (t - a.time) / (b.time - a.time) : 0
        const pa  = latLngToVec3(a.lat, a.lng)
        const pb  = latLngToVec3(b.lat, b.lng)
        marker.position.copy(slerp(pa, pb, Math.min(1, Math.max(0, seg))))

        // Pulse glow
        const glow = s.glows[c.name]
        if (glow) {
          const pulse = 0.3 + 0.1 * Math.sin(now * 0.003 + c.name.charCodeAt(0))
          ;(glow.material as THREE.MeshBasicMaterial).opacity = pulse
        }
      })

      // Trigger meetings
      if (!s.shownMeetings) s.shownMeetings = new Set()
      day?.meetings?.forEach((m, i) => {
        if (!s.shownMeetings.has(i) && t >= m.meeting_time && t < m.meeting_time + 0.05) {
          s.shownMeetings.add(i)
          s.spawnRing(m.lat, m.lng)
          const pos = latLngToVec3(m.lat, m.lng, GLOBE_R + 0.2)
          const proj = toScreen(pos, s.camera, s.W, s.H)
          setConv({ msgs: m.conversation, x: proj.x, y: proj.y })
          setTimeout(() => setConv(null), 7000)
        }
      })

      // Animate rings
      for (let i = s.ringPool.length - 1; i >= 0; i--) {
        const ring = s.ringPool[i]
        const age  = (now - ring.born) / ring.life
        if (age >= 1) {
          s.scene.remove(ring.mesh)
          s.ringPool.splice(i, 1)
        } else {
          ring.mesh.scale.setScalar(1 + age * 2)
          ;(ring.mesh.material as THREE.MeshBasicMaterial).opacity = 0.8 * (1 - age)
        }
      }

      s.controls.update()
      s.renderer.render(s.scene, s.camera)
    }
    s.playing = playing
    s.t = s.t ?? 0
    animId = requestAnimationFrame(animate)
    return () => cancelAnimationFrame(animId)
  }, [simData, playing, speed])

  // Sync playing/speed into ref
  useEffect(() => { if (stateRef.current) stateRef.current.playing = playing }, [playing])

  if (!simData) return <div style={{ color: '#f0c040', display:'flex', alignItems:'center', justifyContent:'center', height:'100vh', fontSize:'1.4rem' }}>Loading simulation…</div>

  const day = simData.days[dayIdx]

  return (
    <div style={{ width:'100vw', height:'100vh', position:'relative', background:'#000510', overflow:'hidden' }}>

      {/* Three.js canvas mount */}
      <div ref={mountRef} style={{ position:'absolute', inset:0 }} />

      {/* Top bar */}
      <div style={{
        position:'absolute', top:0, left:0, right:0,
        padding:'10px 20px', display:'flex', alignItems:'center', gap:12,
        background:'rgba(0,5,16,0.85)', borderBottom:'1px solid #1a2a4a',
        backdropFilter:'blur(8px)', zIndex:10
      }}>
        <span style={{ color:'#f0c040', fontWeight:700, letterSpacing:2, fontSize:'1rem' }}>CIVILIZATION 2.0 — GLOBE</span>
        <div style={{ flex:1 }} />
        <button onClick={() => { stateRef.current.dayIdx = Math.max(0, dayIdx - 1); stateRef.current.t = 0; stateRef.current.shownMeetings = new Set(); setDayIdx(stateRef.current.dayIdx) }} style={btnStyle}>◀ Prev</button>
        <button onClick={() => setPlaying(p => !p)} style={{ ...btnStyle, background:'#f0c040', color:'#111', fontWeight:700 }}>{playing ? '⏸ Pause' : '▶ Play'}</button>
        <button onClick={() => { stateRef.current.dayIdx = Math.min(9, dayIdx + 1); stateRef.current.t = 0; stateRef.current.shownMeetings = new Set(); setDayIdx(stateRef.current.dayIdx) }} style={btnStyle}>Next ▶</button>
        <span style={{ color:'#e6edf3', fontWeight:600 }}>Day {dayIdx + 1} / 10</span>
        <div style={{ width:140, height:6, background:'#1a2a4a', borderRadius:3, overflow:'hidden' }}>
          <div style={{ width:`${dayT * 100}%`, height:'100%', background:'#4f8ef7', transition:'width 0.1s' }} />
        </div>
        {([0.5,1,2,4] as const).map(s => (
          <button key={s} onClick={() => setSpeed(s)} style={{ ...btnStyle, ...(speed === s ? { borderColor:'#f0c040', color:'#f0c040' } : {}) }}>{s}×</button>
        ))}
      </div>

      {/* Sidebar */}
      <div style={{
        position:'absolute', top:54, right:0, bottom:0, width:300,
        background:'rgba(0,5,16,0.88)', borderLeft:'1px solid #1a2a4a',
        backdropFilter:'blur(8px)', zIndex:10, overflowY:'auto', padding:14,
        display:'flex', flexDirection:'column', gap:10
      }}>
        <div style={{ fontSize:'.7rem', letterSpacing:2, color:'#4f8ef7', fontWeight:700, marginBottom:4 }}>DAY {dayIdx + 1} — MEETINGS</div>
        {day?.meetings?.length ? day.meetings.map((m, i) => (
          <div key={i} style={{ background:'#0d1a2e', border:'1px solid #1a2a4a', borderRadius:8, padding:'8px 10px', fontSize:'.78rem' }}>
            <div style={{ fontWeight:700, marginBottom:4 }}>
              <span style={{ color: simData.citizens.find(c=>c.name===m.citizen_a)?.color }}>{m.citizen_a}</span>
              <span style={{ color:'#444', margin:'0 6px' }}>×</span>
              <span style={{ color: simData.citizens.find(c=>c.name===m.citizen_b)?.color }}>{m.citizen_b}</span>
            </div>
            <div style={{ color:'#556', fontSize:'.7rem' }}>at t={m.meeting_time.toFixed(2)} · {m.lat.toFixed(1)}°, {m.lng.toFixed(1)}°</div>
          </div>
        )) : <div style={{ color:'#334', fontSize:'.78rem' }}>No meetings today</div>}

        <div style={{ fontSize:'.7rem', letterSpacing:2, color:'#4f8ef7', fontWeight:700, marginTop:8, marginBottom:4 }}>CITIZENS</div>
        {simData.citizens.map(c => {
          const tasks   = day?.tasks?.[c.name] ?? []
          const done    = tasks.filter(t => t.completed).length
          const total   = tasks.length || 1
          return (
            <div key={c.name} style={{ display:'flex', alignItems:'center', gap:8, padding:'5px 6px', borderRadius:7, background:'#0a1525' }}>
              <div style={{ width:10, height:10, borderRadius:'50%', background:c.color, flexShrink:0 }} />
              <div style={{ flex:1, minWidth:0 }}>
                <div style={{ fontSize:'.78rem', fontWeight:700, color:c.color, whiteSpace:'nowrap', overflow:'hidden', textOverflow:'ellipsis' }}>{c.name}</div>
                <div style={{ fontSize:'.65rem', color:'#556' }}>{c.job}</div>
              </div>
              <div style={{ fontSize:'.7rem', color:'#8b949e', flexShrink:0 }}>{done}/{total}</div>
              <div style={{ width:40, height:5, background:'#1a2a4a', borderRadius:3, overflow:'hidden', flexShrink:0 }}>
                <div style={{ width:`${(done/total)*100}%`, height:'100%', background:c.color }} />
              </div>
            </div>
          )
        })}
      </div>

      {/* Hover Tooltip */}
      {tooltip && (
        <div style={{
          position:'absolute',
          left: Math.min(tooltip.x + 14, window.innerWidth - 260),
          top:  Math.min(tooltip.y - 10, window.innerHeight - 300),
          width:240, background:'rgba(5,12,28,0.97)', border:`1px solid ${tooltip.citizen.color}55`,
          borderRadius:12, padding:14, zIndex:50, pointerEvents:'none',
          boxShadow:`0 0 20px ${tooltip.citizen.color}33`
        }}>
          <div style={{ color:tooltip.citizen.color, fontWeight:700, fontSize:'.92rem', marginBottom:3 }}>{tooltip.citizen.name}</div>
          <div style={{ color:'#58a6ff', fontSize:'.72rem', marginBottom:10 }}>{tooltip.citizen.job}</div>
          <div style={{ fontSize:'.68rem', letterSpacing:1, color:'#445', fontWeight:700, marginBottom:6 }}>TODAY'S TASKS</div>
          {tooltip.tasks.map((t, i) => (
            <div key={i} style={{ display:'flex', gap:6, alignItems:'flex-start', marginBottom:4, fontSize:'.76rem' }}>
              <span>{t.completed ? '✅' : '⬜'}</span>
              <span style={{ color: t.completed ? '#a5d6a7' : '#8b949e', lineHeight:1.35 }}>{t.text}</span>
            </div>
          ))}
          {tooltip.lastConv && (
            <>
              <div style={{ fontSize:'.68rem', letterSpacing:1, color:'#445', fontWeight:700, marginTop:10, marginBottom:6 }}>LAST CONVERSATION</div>
              <div style={{ fontSize:'.73rem', color:'#cdd9e5', fontStyle:'italic', lineHeight:1.4 }}>
                "{tooltip.lastConv[0]?.text?.slice(0, 90)}…"
              </div>
            </>
          )}
        </div>
      )}

      {/* Conversation bubble */}
      {conv && (
        <div style={{
          position:'absolute',
          left: Math.min(conv.x + 10, window.innerWidth - 280),
          top:  Math.max(conv.y - 180, 60),
          width:270, background:'rgba(5,12,28,0.97)', border:'1px solid #f0c04055',
          borderRadius:14, padding:14, zIndex:50, pointerEvents:'none',
          boxShadow:'0 0 24px rgba(240,192,64,0.2)', animation:'fadeIn .25s ease'
        }}>
          <div style={{ fontSize:'.65rem', letterSpacing:2, color:'#f0c040', fontWeight:700, marginBottom:8 }}>ENCOUNTER — DAY {dayIdx + 1}</div>
          {conv.msgs.map((m, i) => (
            <div key={i} style={{ marginBottom:7 }}>
              <div style={{ color:m.color, fontSize:'.72rem', fontWeight:700, marginBottom:2 }}>{m.speaker}</div>
              <div style={{ color:'#cdd9e5', fontSize:'.78rem', lineHeight:1.45 }}>{m.text}</div>
            </div>
          ))}
        </div>
      )}

      <style>{`@keyframes fadeIn{from{opacity:0;transform:translateY(8px)}to{opacity:1;transform:none}}`}</style>
    </div>
  )
}

function toScreen(pos: THREE.Vector3, camera: THREE.Camera, W: number, H: number) {
  const v = pos.clone().project(camera)
  return { x: (v.x + 1) / 2 * W, y: (-v.y + 1) / 2 * H }
}

const btnStyle: React.CSSProperties = {
  background:'rgba(255,255,255,0.05)', border:'1px solid #1a2a4a', borderRadius:8,
  color:'#e6edf3', padding:'5px 12px', cursor:'pointer', fontSize:'.8rem'
}
