/**
 * three.js robot arm (IRB 2400-16) and tool/spindle/Fraese_mit_FTS mesh builders.
 */

import * as THREE from "three";
import { fkFrames } from "./kinematics.js";
import { cutterAxisUpLocal } from "./stock.js";

export const toQuat = (q) => new THREE.Quaternion(q[1], q[2], q[3], q[0]);

export function applyPose(obj, pose) {
  obj.position.set(pose.p[0], pose.p[1], pose.p[2]);
  obj.quaternion.copy(toQuat(pose.q));
}

export function triad(size, opacity = 1) {
  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.Float32BufferAttribute([0, 0, 0, size, 0, 0, 0, 0, 0, 0, size, 0, 0, 0, 0, 0, 0, size], 3));
  geo.setAttribute("color", new THREE.Float32BufferAttribute([1, 0.2, 0.2, 1, 0.2, 0.2, 0.2, 0.75, 0.2, 0.2, 0.75, 0.2, 0.25, 0.45, 1, 0.25, 0.45, 1], 3));
  return new THREE.LineSegments(geo, new THREE.LineBasicMaterial({ vertexColors: true, transparent: opacity < 1, opacity }));
}

export function cyl(r, len, axis, mat, center = [0, 0, 0]) {
  const mesh = new THREE.Mesh(new THREE.CylinderGeometry(r, r, len, 32), mat);
  if (axis === "x") mesh.rotation.z = -Math.PI / 2;
  if (axis === "z") mesh.rotation.x = Math.PI / 2;
  mesh.position.set(...center);
  return mesh;
}

export function box(sx, sy, sz, center, mat) {
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(sx, sy, sz), mat);
  mesh.position.set(...center);
  return mesh;
}

export function buildRobot(model) {
  const orange = new THREE.MeshStandardMaterial({ color: 0xf08a24, roughness: 0.5, metalness: 0.1 });
  const dark = new THREE.MeshStandardMaterial({ color: 0x3c4043, roughness: 0.7, metalness: 0.2 });
  const steel = new THREE.MeshStandardMaterial({ color: 0xb0b6bd, roughness: 0.35, metalness: 0.6 });
  const { a1, d1, a2, a3, d4, d6 } = model;
  const root = new THREE.Group();

  const base = new THREE.Group();
  base.add(box(460, 460, 40, [0, 0, 20], dark), cyl(190, 200, "z", dark, [0, 0, 140]));
  root.add(base);

  const links = Array.from({ length: 6 }, () => new THREE.Group());
  links[0].add(cyl(175, 120, "z", orange, [0, 0, 300]), box(300, 250, d1 - 360, [a1 * 0.4, 0, (360 + d1) / 2], orange), cyl(115, 300, "y", dark, [a1, 0, d1]));
  links[1].add(box(140, 110, a2, [0, 0, a2 / 2], orange), cyl(100, 230, "y", orange, [0, 0, a2]));
  links[2].add(box(190, 170, 180, [-95, 0, a3 * 0.55], orange), cyl(62, d4 - 60, "x", orange, [(d4 - 60) / 2, 0, a3]));
  links[3].add(cyl(62, 70, "x", orange, [-45, 0, 0]), box(50, 18, 110, [0, 50, 0], orange), box(50, 18, 110, [0, -50, 0], orange));
  links[4].add(cyl(48, 90, "y", dark, [0, 0, 0]), cyl(40, d6 - 12, "x", orange, [(d6 - 12) / 2, 0, 0]));
  links[5].add(cyl(42, 12, "x", steel, [-6, 0, 0]));
  links.forEach((l) => root.add(l));
  root.traverse((o) => { if (o.isMesh) o.castShadow = true; });

  return {
    root,
    setJoints(j) { fkFrames(model, j).links.forEach((f, i) => applyPose(links[i], f)); },
  };
}

export function rebuildToolMesh(toolGroup, tool, cutterSpec) {
  toolGroup.traverse((o) => { o.geometry?.dispose?.(); o.material?.dispose?.(); });
  toolGroup.clear();
  if (!tool) return;

  const p = tool.tframe.p, totalDist = Math.hypot(...p);
  if (totalDist > 1 && cutterSpec) {
    const pTcp = new THREE.Vector3(...p), qTcp = toQuat(tool.tframe.q);
    const shaftDir = new THREE.Vector3(...cutterAxisUpLocal(cutterSpec.cutterAxis || "+Z")).applyQuaternion(qTcp).normalize();
    const alignQ = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), shaftDir);
    const R = Math.max(0.5, cutterSpec.cutterRadius || 6);
    const spindleR = Math.max(0, cutterSpec.spindleRadius || 0);
    const spindleLen = Math.max(10, cutterSpec.spindleLength || 120);
    const isSideMount = Math.abs(shaftDir.z) < 0.5 && Math.hypot(pTcp.x, pTcp.y) > 30;

    const cutterMat = new THREE.MeshStandardMaterial({ color: 0xe2e8f0, roughness: 0.28, metalness: 0.18 });
    const colletMat = new THREE.MeshStandardMaterial({ color: 0x6b7585, roughness: 0.36, metalness: 0.22 });
    const spindleMat = new THREE.MeshStandardMaterial({ color: 0x4b5563, roughness: 0.42, metalness: 0.15 });

    const addSpan = (r, s0, s1, mat, offset = null) => {
      if (s1 - s0 <= 0.5) return;
      const m = cyl(r, s1 - s0, "y", mat);
      m.position.copy(pTcp).addScaledVector(shaftDir, (s0 + s1) / 2);
      if (offset) m.position.add(offset);
      m.quaternion.copy(alignQ);
      toolGroup.add(m);
    };
    const addCutter = (fluteLen) => {
      if (cutterSpec.cutterType === "ball") {
        const ball = new THREE.Mesh(new THREE.SphereGeometry(R, 20, 14), cutterMat);
        ball.position.copy(pTcp).addScaledVector(shaftDir, R);
        toolGroup.add(ball);
        addSpan(R, R, fluteLen, cutterMat);
      } else addSpan(R, 0, fluteLen, cutterMat);
    };

    if (isSideMount) {
      const fluteLen = Math.max(R, cutterSpec.fluteLength || 50);
      const uOut = new THREE.Vector3(0, 0, 1);
      const uUp = shaftDir.clone().addScaledVector(uOut, -shaftDir.dot(uOut)).normalize();
      const uSide = new THREE.Vector3().crossVectors(uUp, uOut).normalize();
      const frameQ = new THREE.Quaternion().setFromRotationMatrix(new THREE.Matrix4().makeBasis(uSide, uUp, uOut));
      const housingMat = new THREE.MeshStandardMaterial({ color: 0xbac3cf, roughness: 0.38, metalness: 0.18 });
      const ftsMat = new THREE.MeshStandardMaterial({ color: 0x9aa4b2, roughness: 0.35, metalness: 0.22 });

      const zSpindle = Math.max(80, pTcp.z);
      const ftsH = Math.min(57, Math.max(20, zSpindle - 65));
      const housingH = Math.max(60, (zSpindle + 59) - ftsH);

      toolGroup.add(cyl(50, ftsH, "z", ftsMat, [0, 0, ftsH / 2]));
      const ftsConn = box(33, 50, 33, [0, 0, 0], ftsMat);
      ftsConn.position.copy(uSide).multiplyScalar(59.5).addScaledVector(uOut, ftsH - 16.5);
      ftsConn.quaternion.copy(frameQ);

      const housingBottom = pTcp.clone().addScaledVector(shaftDir, fluteLen + 30);
      const housing = box(100, 183, housingH, [0, 0, 0], housingMat);
      housing.position.copy(uSide).multiplyScalar(pTcp.dot(uSide))
        .addScaledVector(uUp, housingBottom.dot(uUp) + 91.5)
        .addScaledVector(uOut, ftsH + housingH / 2);
      housing.quaternion.copy(frameQ);
      toolGroup.add(ftsConn, housing);

      addSpan(spindleR > 0 ? spindleR : 40, fluteLen + 213, fluteLen + 363, spindleMat);
      addSpan(12.5, fluteLen + 363, fluteLen + 413, colletMat, uSide.clone().multiplyScalar(-15).addScaledVector(uOut, -15));
      addSpan(15, fluteLen, fluteLen + 30, colletMat);
      addCutter(fluteLen);
    } else {
      const fluteLen = Math.min(Math.max(R, cutterSpec.fluteLength || 50), totalDist);
      addCutter(fluteLen);
      const colletEnd = Math.min(totalDist, fluteLen + 16);
      const colletR = Math.max(R + 3, Math.min(spindleR > 0 ? spindleR * 0.62 : R * 2.2 + 4, R * 2.2 + 4));
      addSpan(colletR, fluteLen, colletEnd, colletMat);
      let backS = colletEnd;
      if (spindleR > 0 && totalDist > fluteLen + 16) {
        backS = Math.min(totalDist, fluteLen + 14 + spindleLen);
        addSpan(spindleR, fluteLen + 14, backS, spindleMat);
      }
      const backPt = pTcp.clone().addScaledVector(shaftDir, backS);
      if (backPt.length() > 1) {
        const neck = cyl(Math.min(20, Math.max(8, spindleR * 0.45)), backPt.length(), "y", colletMat);
        neck.position.copy(backPt).multiplyScalar(0.5);
        neck.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), backPt.clone().normalize());
        toolGroup.add(neck);
      }
    }
    const tcp = triad(45);
    applyPose(tcp, tool.tframe);
    toolGroup.add(tcp);
  } else {
    if (totalDist > 1) {
      const body = cyl(14, totalDist, "y", new THREE.MeshStandardMaterial({ color: 0x80868b, roughness: 0.4 }));
      body.position.set(p[0] / 2, p[1] / 2, p[2] / 2);
      body.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), new THREE.Vector3(...p).normalize());
      toolGroup.add(body);
    }
    const tcp = triad(90);
    applyPose(tcp, tool.tframe);
    toolGroup.add(tcp);
  }
  toolGroup.traverse((o) => { if (o.isMesh) o.castShadow = true; });
}
