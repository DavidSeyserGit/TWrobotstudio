/**
 * three.js scene orchestrator: camera, OrbitControls, lighting, path/trace/target
 * overlays, picking, and delegates to robotMesh.js and stockMesh.js.
 */

import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { CSS2DObject, CSS2DRenderer } from "three/addons/renderers/CSS2DRenderer.js";
import { Line2 } from "three/addons/lines/Line2.js";
import { LineGeometry } from "three/addons/lines/LineGeometry.js";
import { LineMaterial } from "three/addons/lines/LineMaterial.js";
import { fkFrames } from "./kinematics.js";
import { applyPose, buildRobot, rebuildToolMesh, triad } from "./robotMesh.js";
import { createStockMeshController } from "./stockMesh.js";

export const KIND_COLORS = { J: 0xe37400, AbsJ: 0xe37400, L: 0x1a73e8, C: 0x9334e6, Wait: 0x80868b };
export const DEFAULT_TRACE_COLOR = "#00c853";
const ERROR_COLOR = 0xd93025;

const VIEW_DIRS = {
  iso: new THREE.Vector3(1, -1, 0.8),
  top: new THREE.Vector3(0, -0.002, 1),
  front: new THREE.Vector3(1, 0, 0.0001),
  side: new THREE.Vector3(0, -1, 0.0001),
};

export function createViewer(container, model, { onPick, traceColor = DEFAULT_TRACE_COLOR } = {}) {
  THREE.Object3D.DEFAULT_UP.set(0, 0, 1);

  const renderer = new THREE.WebGLRenderer({ antialias: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  container.appendChild(renderer.domElement);

  const labelRenderer = new CSS2DRenderer();
  labelRenderer.domElement.className = "sim-labels";
  container.appendChild(labelRenderer.domElement);

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(40, 1, 10, 60000);
  camera.up.set(0, 0, 1);
  camera.position.set(2800, -2600, 2100);

  const controls = new OrbitControls(camera, renderer.domElement);
  controls.target.set(700, 0, 600);
  controls.update();

  scene.add(new THREE.HemisphereLight(0xffffff, 0x8a95a5, 0.85));
  const sun = new THREE.DirectionalLight(0xfffdf8, 1.85);
  sun.position.set(2200, -1400, 1800);
  sun.castShadow = true;
  sun.shadow.mapSize.set(2048, 2048);
  sun.shadow.bias = -0.0005;
  sun.shadow.normalBias = 1.5;
  const fill = new THREE.DirectionalLight(0xd8e8ff, 0.32);
  fill.position.set(-1800, 1600, 1200);
  scene.add(sun, sun.target, fill, new THREE.AxesHelper(250));

  let grid = null, toolKey = null, cutterSpec = null;
  let traceGeo = null, traceSegments = 0, pickables = [];
  let pathLine = null, traceLine = null, targetsGroup = null, labelsGroup = null, pathBox = null;
  const options = { robot: true, targets: true, labels: true, path: true, stock: true, trace: true };
  const traceMat = new LineMaterial({ color: new THREE.Color(traceColor), linewidth: 3, worldUnits: false });
  traceMat.userData.shared = true;

  const robot = buildRobot(model);
  const toolGroup = new THREE.Group();
  const stockGroup = new THREE.Group();
  const overlay = new THREE.Group();
  scene.add(robot.root, toolGroup, stockGroup, overlay);

  let pending = false;
  function requestRender() {
    if (pending) return;
    pending = true;
    requestAnimationFrame(() => {
      pending = false;
      renderer.render(scene, camera);
      labelRenderer.render(scene, camera);
    });
  }
  controls.addEventListener("change", requestRender);

  const stockCtrl = createStockMeshController(stockGroup, sun, requestRender);

  const ro = new ResizeObserver(() => {
    const w = Math.max(1, container.clientWidth), h = Math.max(1, container.clientHeight);
    renderer.setSize(w, h); labelRenderer.setSize(w, h);
    traceMat.resolution.set(w, h);
    camera.aspect = w / h; camera.updateProjectionMatrix();
    requestRender();
  });
  ro.observe(container);

  const raycaster = new THREE.Raycaster();
  let downAt = null;
  renderer.domElement.addEventListener("pointerdown", (e) => { downAt = [e.clientX, e.clientY]; });
  renderer.domElement.addEventListener("pointerup", (e) => {
    if (!downAt || !onPick || Math.hypot(e.clientX - downAt[0], e.clientY - downAt[1]) > 4) return;
    const rect = renderer.domElement.getBoundingClientRect();
    raycaster.setFromCamera(
      new THREE.Vector2(((e.clientX - rect.left) / rect.width) * 2 - 1, -((e.clientY - rect.top) / rect.height) * 2 + 1),
      camera
    );
    raycaster.params.Points.threshold = (camera.position.distanceTo(controls.target) * Math.tan((camera.fov * Math.PI) / 360) * 12) / rect.height;
    const hit = raycaster.intersectObjects(pickables.filter((o) => o.visible && o.parent?.visible !== false), false)[0];
    if (!hit) return;
    const t = hit.object.userData.targets ? hit.object.userData.targets[hit.index] : hit.object.userData.target;
    if (t) onPick(t);
  });

  function clearOverlay() {
    overlay.traverse((o) => {
      o.geometry?.dispose?.();
      if (o.material && !o.material.userData?.shared) o.material.dispose?.();
      if (o.isCSS2DObject) o.element.remove();
    });
    overlay.clear();
    pickables = [];
    traceGeo = pathLine = traceLine = targetsGroup = labelsGroup = pathBox = null;
  }

  function addLabel(parent, text, pos, cls, target) {
    const el = document.createElement("div");
    el.className = `sim-label ${cls || ""}`.trim();
    el.textContent = text;
    if (target && onPick) el.addEventListener("click", () => onPick(target));
    const obj = new CSS2DObject(el);
    obj.position.set(...pos);
    parent.add(obj);
  }

  const badSphereGeo = new THREE.SphereGeometry(9, 16, 12);
  const badSphereMat = new THREE.MeshBasicMaterial({ color: ERROR_COLOR });
  badSphereMat.userData.shared = true;

  function applyOptions() {
    robot.root.visible = toolGroup.visible = options.robot;
    stockGroup.visible = options.stock;
    if (pathLine) pathLine.visible = options.path;
    if (traceLine) traceLine.visible = options.trace;
    if (targetsGroup) targetsGroup.visible = options.targets;
    if (labelsGroup) labelsGroup.visible = options.labels;
    requestRender();
  }

  function setResult(result) {
    clearOverlay();
    const { samples, segments, targets, wobjs } = result, n = samples.length;
    const pos = new Float32Array(n * 3), col = new Float32Array(n * 3), c = new THREE.Color();
    for (let i = 0; i < n; i++) {
      pos.set(samples[i].p, i * 3);
      const seg = samples[i].seg >= 0 ? segments[samples[i].seg] : null;
      c.setHex(!seg ? KIND_COLORS.J : seg.ok ? KIND_COLORS[seg.kind] ?? 0x888888 : ERROR_COLOR);
      col.set([c.r, c.g, c.b], i * 3);
    }

    const pathGeo = new THREE.BufferGeometry();
    pathGeo.setAttribute("position", new THREE.BufferAttribute(pos, 3));
    pathGeo.setAttribute("color", new THREE.BufferAttribute(col, 3));
    pathGeo.computeBoundingBox();
    pathBox = pathGeo.boundingBox.clone();
    pathLine = new THREE.Line(pathGeo, new THREE.LineBasicMaterial({ vertexColors: true, transparent: true, opacity: 0.45 }));

    traceGeo = new LineGeometry();
    traceGeo.setPositions(n > 1 ? pos : new Float32Array([...pos, ...pos]));
    traceSegments = Math.max(1, n - 1);
    traceGeo.instanceCount = 0;
    traceLine = new Line2(traceGeo, traceMat);
    traceLine.renderOrder = 2;

    targetsGroup = new THREE.Group();
    labelsGroup = new THREE.Group();
    overlay.add(pathLine, traceLine, targetsGroup, labelsGroup);

    const seenPos = new Set(), seenName = new Set(), dots = [];
    const NAMED = /^[A-Za-z_][A-Za-z0-9_]*(\{[^}]*\})?$/;
    for (const t of targets) {
      const key = t.pose.p.map((v) => v.toFixed(1)).join(",");
      if (!seenPos.has(key) || !t.ok) { seenPos.add(key); dots.push(t); }
      if (!NAMED.test(t.label || "") || seenName.has(t.label)) continue;
      seenName.add(t.label);
      if (seenName.size <= 150) {
        const fr = triad(45, 0.85);
        applyPose(fr, t.pose);
        targetsGroup.add(fr);
        addLabel(labelsGroup, t.label, t.pose.p, t.ok ? (t.role === "cir" ? "cir" : "") : "bad", t);
      }
    }
    if (dots.length) {
      const dpos = new Float32Array(dots.length * 3), dcol = new Float32Array(dots.length * 3);
      dots.forEach((t, i) => {
        dpos.set(t.pose.p, i * 3);
        c.setHex(!t.ok ? ERROR_COLOR : t.role === "cir" ? 0x9334e6 : 0x0b8043);
        dcol.set([c.r, c.g, c.b], i * 3);
      });
      const dgeo = new THREE.BufferGeometry();
      dgeo.setAttribute("position", new THREE.BufferAttribute(dpos, 3));
      dgeo.setAttribute("color", new THREE.BufferAttribute(dcol, 3));
      const many = dots.length > 300;
      const points = new THREE.Points(dgeo, new THREE.PointsMaterial({
        size: many ? 3 : 7, sizeAttenuation: false, vertexColors: true, transparent: many, opacity: many ? 0.6 : 1,
      }));
      points.userData.targets = dots;
      targetsGroup.add(points);
      pickables.push(points);
      for (const t of dots.filter((d) => !d.ok)) {
        const mesh = new THREE.Mesh(badSphereGeo, badSphereMat);
        mesh.position.set(...t.pose.p);
        mesh.userData.target = t;
        overlay.add(mesh);
        pickables.push(mesh);
        if (!seenName.has(t.label)) addLabel(overlay, t.label, t.pose.p, "bad", t);
      }
    }

    for (const w of wobjs) {
      if (w.name === "wobj0") continue;
      const fr = triad(160);
      applyPose(fr, w.frame);
      overlay.add(fr);
      addLabel(labelsGroup, w.name, w.frame.p, "wobj");
    }
    applyOptions();
  }

  function setTool(tool) {
    const specKey = cutterSpec
      ? `${cutterSpec.cutterType}|${cutterSpec.cutterAxis || "+Z"}|${cutterSpec.cutterRadius}|${cutterSpec.fluteLength}|${cutterSpec.spindleRadius}|${cutterSpec.spindleLength}`
      : "plain";
    const key = tool ? `${tool.name}|${tool.tframe.p.join(",")}|${tool.tframe.q.join(",")}|${specKey}` : "none";
    if (key === toolKey) return;
    toolKey = key;
    rebuildToolMesh(toolGroup, tool, cutterSpec);
  }

  function focusBox(includeRobot) {
    const bb = new THREE.Box3();
    if (pathBox) bb.union(pathBox);
    if (stockCtrl.hasStock() && options.stock) bb.union(new THREE.Box3().setFromObject(stockGroup));
    if (includeRobot || bb.isEmpty()) bb.union(new THREE.Box3().setFromObject(robot.root));
    return bb;
  }

  function placeCamera(bb, dir) {
    const center = bb.getCenter(new THREE.Vector3());
    const dist = (Math.max(200, bb.getSize(new THREE.Vector3()).length()) / 2) / Math.tan((camera.fov * Math.PI) / 360) * 1.15;
    controls.target.copy(center);
    camera.position.copy(center).addScaledVector(dir.clone().normalize(), dist);
    camera.lookAt(center);
    controls.update();
    requestRender();
  }

  function setTheme(dark) {
    const d = Boolean(dark);
    scene.background = new THREE.Color(d ? 0x15191e : 0xf3f6fa);
    if (grid) { scene.remove(grid); grid.geometry.dispose(); grid.material.dispose(); }
    grid = new THREE.GridHelper(4000, 40, d ? 0x4b5563 : 0xaab4c3, d ? 0x2b333c : 0xd7dde8);
    grid.rotation.x = Math.PI / 2;
    scene.add(grid);
    stockCtrl.setTheme(d);
    requestRender();
  }

  setTheme(false);
  robot.setJoints([0, 0, 0, 0, 30, 0]);
  return {
    setResult, requestRender, setTheme,
    setStock: (sim, opts) => { stockCtrl.setStock(sim, opts); applyOptions(); },
    updateStock: (dirty) => stockCtrl.updateStock(dirty),
    setStockDisplay: (opts) => stockCtrl.setDisplay(opts),
    setCutter: (spec) => { cutterSpec = spec ? { ...spec } : null; toolKey = null; },
    setOptions: (next) => { Object.assign(options, next); applyOptions(); },
    setTraceColor: (color) => { traceMat.color.set(color); requestRender(); },
    setState({ joints, tool, traceCount }) {
      robot.setJoints(joints); setTool(tool);
      applyPose(toolGroup, fkFrames(model, joints).tool0);
      if (traceGeo) traceGeo.instanceCount = Math.min(traceSegments, Math.max(0, traceCount - 1));
      requestRender();
    },
    fit: () => placeCamera(focusBox(true), camera.position.clone().sub(controls.target)),
    setView: (name) => placeCamera(focusBox(name === "iso"), VIEW_DIRS[name] || VIEW_DIRS.iso),
    dispose() {
      ro.disconnect(); clearOverlay(); stockCtrl.clear();
      controls.dispose(); traceMat.dispose(); renderer.dispose();
      renderer.domElement.remove(); labelRenderer.domElement.remove();
    },
  };
}
