'use client';

import {
  AmbientLight,
  Box3,
  BoxGeometry,
  CircleGeometry,
  CylinderGeometry,
  DirectionalLight,
  ExtrudeGeometry,
  Float32BufferAttribute,
  Group,
  LinearFilter,
  Matrix4,
  Mesh,
  MeshBasicMaterial,
  MeshPhysicalMaterial,
  MeshStandardMaterial,
  PerspectiveCamera,
  Plane,
  Quaternion,
  Raycaster,
  Scene,
  Shape,
  ShapeGeometry,
  SRGBColorSpace,
  Vector2,
  Vector3,
  WebGLRenderer,
  CanvasTexture,
  type BufferGeometry,
  type Camera,
  type Texture,
} from 'three';
import { isAppVisible, subscribeAppVisibility } from '../../../lib/app-visibility';

export interface DeviceShapeProfile {
  readonly id: 'ios-phone' | 'ios-tablet' | 'android-phone' | 'android-tablet';
  readonly bezel: number;
  readonly bodyRadius: number;
  readonly screenRadius: number;
  readonly depth: number;
  readonly backColor: number;
  readonly frameColor: number;
  readonly buttons: ReadonlyArray<{
    readonly edge: 'left' | 'right' | 'top';
    readonly offset: number;
    readonly length: number;
  }>;
  readonly camera: {
    readonly width: number;
    readonly height: number;
    readonly insetX: number;
    readonly insetY: number;
    readonly lensRadius: number;
    readonly lenses: ReadonlyArray<readonly [number, number]>;
    readonly flash: readonly [number, number] | null;
  };
}

const IOS_PHONE_SHAPE: DeviceShapeProfile = {
  id: 'ios-phone',
  bezel: 0.052,
  bodyRadius: 0.165,
  screenRadius: 0.118,
  depth: 0.088,
  backColor: 0x3b4354,
  frameColor: 0xc2c8d2,
  buttons: [
    { edge: 'right', offset: 0.35, length: 0.3 },
    { edge: 'left', offset: 0.56, length: 0.11 },
    { edge: 'left', offset: 0.32, length: 0.18 },
    { edge: 'left', offset: 0.08, length: 0.18 },
  ],
  camera: {
    width: 0.4,
    height: 0.44,
    insetX: 0.26,
    insetY: 0.29,
    lensRadius: 0.068,
    lenses: [
      [-0.085, 0.095],
      [0.085, -0.095],
      [-0.085, -0.095],
    ],
    flash: [0.09, 0.11],
  },
};

const ANDROID_PHONE_SHAPE: DeviceShapeProfile = {
  id: 'android-phone',
  bezel: 0.036,
  bodyRadius: 0.125,
  screenRadius: 0.09,
  depth: 0.086,
  backColor: 0x2f3c42,
  frameColor: 0xb7c0c8,
  buttons: [
    { edge: 'right', offset: 0.58, length: 0.19 },
    { edge: 'right', offset: 0.24, length: 0.32 },
  ],
  camera: {
    width: 0.26,
    height: 0.49,
    insetX: 0.19,
    insetY: 0.3,
    lensRadius: 0.056,
    lenses: [
      [0, 0.115],
      [0, -0.115],
    ],
    flash: [0.095, 0],
  },
};

const IOS_TABLET_SHAPE: DeviceShapeProfile = {
  id: 'ios-tablet',
  bezel: 0.065,
  bodyRadius: 0.105,
  screenRadius: 0.048,
  depth: 0.056,
  backColor: 0x9ca5af,
  frameColor: 0xc9d0d8,
  buttons: [
    { edge: 'top', offset: 0.5, length: 0.15 },
    { edge: 'right', offset: 0.78, length: 0.13 },
    { edge: 'right', offset: 0.58, length: 0.13 },
  ],
  camera: {
    width: 0.2,
    height: 0.2,
    insetX: 0.16,
    insetY: 0.16,
    lensRadius: 0.046,
    lenses: [[0, 0]],
    flash: null,
  },
};

const ANDROID_TABLET_SHAPE: DeviceShapeProfile = {
  ...IOS_TABLET_SHAPE,
  id: 'android-tablet',
  backColor: 0x5c6b73,
};

export function resolveDeviceShape(platform: 'ios' | 'android', name: string, portraitAspect: number): DeviceShapeProfile {
  const namedTablet = /\b(ipad|tablet)\b/i.test(name);
  const namedPhone = /\b(iphone|phone|pixel|galaxy)\b/i.test(name);
  const tablet = namedTablet || (!namedPhone && portraitAspect >= 0.6);
  if (platform === 'ios') return tablet ? IOS_TABLET_SHAPE : IOS_PHONE_SHAPE;
  return tablet ? ANDROID_TABLET_SHAPE : ANDROID_PHONE_SHAPE;
}

const SCREEN_HEIGHT = 2.2;
const Y_AXIS = new Vector3(0, 1, 0);

function roundedPath(width: number, height: number, radius: number) {
  const path = new Shape();
  const r = Math.min(radius, width / 2, height / 2);
  const x = -width / 2;
  const y = -height / 2;
  path.moveTo(x + r, y);
  path.lineTo(x + width - r, y);
  path.quadraticCurveTo(x + width, y, x + width, y + r);
  path.lineTo(x + width, y + height - r);
  path.quadraticCurveTo(x + width, y + height, x + width - r, y + height);
  path.lineTo(x + r, y + height);
  path.quadraticCurveTo(x, y + height, x, y + height - r);
  path.lineTo(x, y + r);
  path.quadraticCurveTo(x, y, x + r, y);
  return path;
}

function updateDisplayUv(geometry: BufferGeometry, width: number, height: number) {
  const position = geometry.getAttribute('position');
  if (!geometry.hasAttribute('uv')) {
    geometry.setAttribute('uv', new Float32BufferAttribute(new Float32Array(position.count * 2), 2));
  }
  const uv = geometry.getAttribute('uv');
  for (let i = 0; i < position.count; i++) {
    uv.setXY(i, (position.getX(i) + width / 2) / width, (position.getY(i) + height / 2) / height);
  }
  uv.needsUpdate = true;
}

function rotationVector(qIn: Quaternion) {
  const q = qIn.clone().normalize();
  if (q.w < 0) q.set(-q.x, -q.y, -q.z, -q.w);
  const len = Math.hypot(q.x, q.y, q.z);
  return len < 1e-8
    ? new Vector3()
    : new Vector3(q.x, q.y, q.z).multiplyScalar((2 * Math.atan2(len, q.w)) / len);
}

function fromVector(vector: Vector3) {
  const angle = vector.length();
  return angle < 1e-8
    ? new Quaternion()
    : new Quaternion().setFromAxisAngle(vector.clone().divideScalar(angle), angle);
}

function createMotion() {
  const gain = 0.0065;
  const omegaSpring = (2 * Math.PI) / 0.5;
  const decay = omegaSpring * 0.78;
  const stepSeconds = 1 / 120;
  const flickThreshold = 4.5;
  const flickLimit = 22;
  const spinDecay = 1.15;
  const settleFreq = 2.0;

  const rotation = new Quaternion();
  const target = new Quaternion();
  const velocity = new Vector3();
  const gestureVelocity = new Vector3();
  let spring: { at: number; rotation: Quaternion; velocity: Vector3; steps: number } | null = null;
  let spin: { at: number; rotation: Quaternion; velocity: Vector3; correction: Vector3 } | null = null;
  let drag: { start: Quaternion; rest: Quaternion; x: number; y: number; error: Vector3; at: number } | null = null;
  let held = false;
  let interruptedDrag = false;
  let lastInput = -Infinity;

  const choose = (rot: Quaternion) => {
    const turn = 2 * Math.atan2(rot.y, rot.w);
    const yaw = Math.max(-Math.PI / 3, Math.min(Math.PI / 3, Math.atan2(Math.sin(turn), Math.cos(turn))));
    return new Quaternion().setFromAxisAngle(Y_AXIS, yaw);
  };

  const beginSpring = (next: Quaternion, now: number) => {
    target.copy(next).normalize();
    spring = { at: now, rotation: rotation.clone(), velocity: velocity.clone(), steps: 0 };
  };

  const advance = (now: number, reduced = false) => {
    if (held || !Number.isFinite(now)) return false;
    if (spin) {
      const s = Math.max(0, (now - spin.at) / 1000);
      const coast = Math.exp(-spinDecay * s);
      const settle = Math.exp(-settleFreq * s);
      const correction = fromVector(spin.correction.clone().multiplyScalar(1 - (1 + settleFreq * s) * settle));
      rotation
        .copy(spin.rotation)
        .premultiply(fromVector(spin.velocity.clone().multiplyScalar((1 - coast) / spinDecay)))
        .premultiply(correction)
        .normalize();
      velocity
        .copy(spin.velocity)
        .multiplyScalar(coast)
        .applyQuaternion(correction)
        .addScaledVector(spin.correction, settleFreq ** 2 * s * settle);
      if (reduced || (rotation.angleTo(target) < 0.01 && velocity.length() < 0.08)) {
        spin = null;
        rotation.copy(target);
        velocity.set(0, 0, 0);
      }
      return true;
    }
    if (drag) {
      const s = Math.min(0.05, Math.max(0, (now - drag.at) / 1000));
      drag.at = now;
      const steps = Math.ceil(s * 120);
      const dt = steps ? s / steps : 0;
      for (let i = 0; i < steps; i++) {
        const error = rotationVector(target.clone().multiply(rotation.clone().invert()));
        if (error.lengthSq() > 1e-10) {
          const axis = error.clone().normalize();
          const turns = Math.round((drag.error.dot(axis) - error.length()) / (2 * Math.PI));
          error.addScaledVector(axis, turns * 2 * Math.PI);
        }
        drag.error.copy(error);
        const w = (2 * Math.PI) / 0.68;
        const accel = error.clampLength(0, 1.2).multiplyScalar(w * w).addScaledVector(velocity, -2 * 1.12 * w);
        velocity.addScaledVector(accel, dt).clampLength(0, 9);
        rotation.premultiply(fromVector(velocity.clone().multiplyScalar(dt))).normalize();
      }
      if (reduced) {
        rotation.copy(target);
        velocity.set(0, 0, 0);
      }
      return steps > 0 || reduced;
    }
    if (!spring) return false;
    const s = Math.max(0, (now - spring.at) / 1000);
    const steps = Math.min(240, Math.floor(s / stepSeconds));
    const integrate = (q: Quaternion, vel: Vector3, dt: number) => {
      const err = rotationVector(target.clone().multiply(q.clone().invert()));
      const accel = err.multiplyScalar(omegaSpring * omegaSpring).addScaledVector(vel, -2 * decay);
      vel.addScaledVector(accel, dt).clampLength(0, 9);
      q.premultiply(fromVector(vel.clone().multiplyScalar(dt))).normalize();
    };
    for (; spring.steps < steps; spring.steps++) integrate(spring.rotation, spring.velocity, stepSeconds);
    rotation.copy(spring.rotation);
    velocity.copy(spring.velocity);
    const nextR = spring.rotation.clone();
    const nextV = spring.velocity.clone();
    integrate(nextR, nextV, stepSeconds);
    const frac = Math.min(1, (s - steps * stepSeconds) / stepSeconds);
    rotation.slerp(nextR, frac);
    velocity.lerp(nextV, frac);
    if (reduced || steps === 240 || (rotation.angleTo(target) < 0.0005 && velocity.length() < 0.005)) {
      rotation.copy(target);
      velocity.set(0, 0, 0);
      spring = null;
    }
    return true;
  };

  const beginDrag = (now: number) => {
    if (held || drag) return;
    advance(now);
    drag = { start: rotation.clone(), rest: target.clone(), x: 0, y: 0, error: new Vector3(), at: now };
    target.copy(rotation);
    gestureVelocity.set(0, 0, 0);
    lastInput = -Infinity;
    spring = null;
    spin = null;
  };

  return {
    rotation,
    advance,
    needsFrame: () => !held && (spring !== null || spin !== null || (drag !== null && (rotation.angleTo(target) > 0.0005 || velocity.length() > 0.005))),
    setPose(next: Quaternion, now: number, immediate = false) {
      advance(now);
      drag = null;
      spin = null;
      beginSpring(next, now);
      if (immediate) {
        rotation.copy(target);
        velocity.set(0, 0, 0);
        spring = null;
      }
    },
    dragActive(active: boolean, now: number) {
      if (active) {
        if (drag || spin) {
          advance(now);
          drag = null;
          spin = null;
        }
        beginDrag(now);
      } else {
        advance(now);
        if (!drag) return;
        if (now - lastInput > 100) gestureVelocity.set(0, 0, 0);
        const prediction = target.clone().premultiply(fromVector(gestureVelocity.clone().multiplyScalar(0.085)));
        velocity.multiplyScalar(0.2).addScaledVector(gestureVelocity, 0.8).clampLength(0, flickLimit);
        const moved = drag.x !== 0 || drag.y !== 0;
        const rest = drag.rest;
        drag = null;
        if (moved && velocity.length() >= flickThreshold) {
          const projected = rotation.clone().premultiply(fromVector(velocity.clone().multiplyScalar(1 / spinDecay)));
          target.copy(choose(projected)).normalize();
          spin = {
            at: now,
            rotation: rotation.clone(),
            velocity: velocity.clone(),
            correction: rotationVector(target.clone().multiply(projected.invert())),
          };
          return;
        }
        beginSpring(moved ? choose(prediction) : rest, now);
      }
    },
    orbit(x: number, y: number, now: number) {
      if (held || ![x, y, now].every(Number.isFinite) || (!x && !y)) return;
      advance(now);
      beginDrag(now);
      if (!drag) return;
      const previous = target.clone();
      drag.x += x;
      drag.y += y;
      target.copy(fromVector(new Vector3(drag.y * gain, drag.x * gain, 0))).multiply(drag.start).normalize();
      const s = (now - lastInput) / 1000;
      gestureVelocity.copy(rotationVector(target.clone().multiply(previous.invert())));
      if (s > 0 && s < 0.1) gestureVelocity.divideScalar(s).clampLength(0, flickLimit);
      else gestureVelocity.set(0, 0, 0);
      lastInput = now;
    },
    hold(active: boolean, now: number) {
      if (held === active) return;
      if (active) {
        interruptedDrag = drag !== null || spin !== null;
        drag = null;
        spin = null;
        spring = null;
        velocity.set(0, 0, 0);
      }
      held = active;
      if (!active) {
        if (interruptedDrag) beginSpring(choose(rotation.clone()), now);
        else if (rotation.angleTo(target) > 0.0005) beginSpring(target, now);
        interruptedDrag = false;
      }
    },
    reset(next: Quaternion, now: number) {
      advance(now);
      drag = null;
      spin = null;
      beginSpring(next, now);
    },
  };
}

function createFraming() {
  const center = new Vector3();
  const target = new Vector3();
  const velocity = new Vector3();
  const bounds = new Box3();
  let distance = 1;
  let targetDistance = 1;
  let distanceVelocity = 0;
  let tanX = 1;
  let tanY = 1;
  let at = 0;
  let initialized = false;
  let moving = false;
  let held = false;

  const advance = (now: number, immediate = false) => {
    if (held) return false;
    const dt = Math.max(0, (now - at) / 1000);
    at = now;
    if (!moving) return false;
    const omega = 14;
    const decay = Math.exp(-omega * dt);
    const error = center.clone().sub(target);
    const coeff = velocity.clone().addScaledVector(error, omega);
    center.copy(error).addScaledVector(coeff, dt).multiplyScalar(decay).add(target);
    velocity.addScaledVector(coeff, -omega * dt).multiplyScalar(decay);
    const distErr = distance - targetDistance;
    const distCoeff = distanceVelocity + omega * distErr;
    distance = targetDistance + (distErr + distCoeff * dt) * decay;
    distanceVelocity = (distanceVelocity - omega * distCoeff * dt) * decay;
    moving =
      center.distanceTo(target) > 0.0005
      || velocity.length() > 0.005
      || Math.abs(distance - targetDistance) > 0.0005
      || Math.abs(distanceVelocity) > 0.005;
    if (immediate || !moving) {
      center.copy(target);
      distance = targetDistance;
      velocity.set(0, 0, 0);
      distanceVelocity = 0;
      moving = false;
    }
    return true;
  };

  return {
    center,
    advance,
    setBounds(next: Box3, vertical: number, aspect: number, now: number, immediate = false) {
      if (next.isEmpty()) return;
      advance(now);
      bounds.copy(next);
      tanY = Math.tan(vertical);
      tanX = tanY * aspect;
      bounds.getCenter(target);
      target.z = 0;
      const size = bounds.getSize(new Vector3());
      targetDistance = Math.max(1, Math.max(size.x / tanX, size.y / tanY) * 0.62 + bounds.max.z);
      moving = true;
      advance(now, immediate || !initialized);
      initialized = true;
    },
    distance() {
      const clearance = Math.max(
        Math.abs(bounds.min.x - center.x) / tanX,
        Math.abs(bounds.max.x - center.x) / tanX,
        Math.abs(bounds.min.y - center.y) / tanY,
        Math.abs(bounds.max.y - center.y) / tanY,
      );
      return Math.max(distance, clearance * 1.02 + bounds.max.z, 1);
    },
    hold(active: boolean, now: number) {
      held = active;
      at = now;
    },
    needsFrame: () => moving && !held,
  };
}

function buildPhoneScene(texture: Texture, rawAspect: number, profile: DeviceShapeProfile) {
  const root = new Group();
  const displayAspect = Math.max(0.35, Math.min(2.8, rawAspect));
  const landscape = displayAspect > 1;
  const screenHeight = landscape ? SCREEN_HEIGHT * Math.min(1, 0.85 / Math.sqrt(displayAspect)) : SCREEN_HEIGHT;
  const screenWidth = screenHeight * displayAspect;
  const width = screenWidth + profile.bezel * 2;
  const height = screenHeight + profile.bezel * 2;
  const backZ = 0.01 - profile.depth;

  const metal = new MeshStandardMaterial({ color: profile.frameColor, metalness: 0.9, roughness: 0.24 });
  const glass = new MeshPhysicalMaterial({ color: 0x0f1218, metalness: 0.12, roughness: 0.18, clearcoat: 1 });
  const backMaterial = new MeshStandardMaterial({ color: profile.backColor, metalness: 0.45, roughness: 0.34 });
  const lensMaterial = new MeshPhysicalMaterial({ color: 0x061024, metalness: 0.65, roughness: 0.1, clearcoat: 1 });
  const screenMaterial = new MeshBasicMaterial({ map: texture, toneMapped: false });
  const flashMaterial = new MeshBasicMaterial({ color: 0xf4ecda });
  const materials = [metal, glass, backMaterial, lensMaterial, screenMaterial, flashMaterial];

  const body = new Mesh(
    new ExtrudeGeometry(roundedPath(width, height, profile.bodyRadius), {
      depth: profile.depth,
      bevelEnabled: true,
      bevelSize: 0.013,
      bevelThickness: 0.013,
      bevelSegments: 3,
      steps: 1,
      curveSegments: 14,
    }),
    metal,
  );
  body.position.z = 0.025 - profile.depth;
  root.add(body);

  const face = new Mesh(
    new ShapeGeometry(roundedPath(width - 0.012, height - 0.012, profile.bodyRadius - 0.008), 18),
    glass,
  );
  face.position.z = 0.04;
  root.add(face);

  const back = new Mesh(
    new ShapeGeometry(roundedPath(width - 0.012, height - 0.012, profile.bodyRadius - 0.008), 18),
    backMaterial,
  );
  back.rotation.y = Math.PI;
  back.position.z = backZ;
  root.add(back);

  const screenGeometry = new ShapeGeometry(roundedPath(screenWidth, screenHeight, profile.screenRadius), 20);
  updateDisplayUv(screenGeometry, screenWidth, screenHeight);
  const display = new Mesh(screenGeometry, screenMaterial);
  display.position.z = 0.043;
  root.add(display);

  for (const { edge, offset, length } of profile.buttons) {
    const posOffset = offset * (height / 2.3);
    const btn = new Mesh(
      new BoxGeometry(edge === 'top' ? length : 0.026, edge === 'top' ? 0.026 : length, profile.depth * 0.62),
      metal,
    );
    btn.position.set(
      edge === 'top' ? posOffset : (edge === 'left' ? -1 : 1) * (width / 2 + 0.015),
      edge === 'top' ? height / 2 + 0.015 : posOffset,
      (0.025 + backZ) / 2,
    );
    root.add(btn);
  }

  const rearCamera = new Group();
  rearCamera.position.set(width / 2 - profile.camera.insetX, height / 2 - profile.camera.insetY, backZ + 0.001);
  rearCamera.rotation.y = Math.PI;
  root.add(rearCamera);

  const plateFront = 0.032;
  const ringDepth = 0.025;
  const cameraPlate = new Mesh(
    new ExtrudeGeometry(
      roundedPath(profile.camera.width, profile.camera.height, Math.min(profile.camera.width, profile.camera.height) / 4),
      { depth: 0.025, bevelEnabled: true, bevelSize: 0.009, bevelThickness: 0.007, bevelSegments: 2 },
    ),
    backMaterial,
  );
  rearCamera.add(cameraPlate);

  for (const [lx, ly] of profile.camera.lenses) {
    const r = profile.camera.lensRadius;
    const ring = new Mesh(new CylinderGeometry(r + 0.014, r + 0.014, ringDepth, 32), metal);
    ring.rotation.x = Math.PI / 2;
    ring.position.set(lx, ly, plateFront + ringDepth / 2 - 0.003);
    rearCamera.add(ring);
    const lens = new Mesh(new CircleGeometry(r, 32), lensMaterial);
    lens.position.set(lx, ly, ring.position.z + ringDepth / 2 + 0.0006);
    rearCamera.add(lens);
  }
  if (profile.camera.flash) {
    const flash = new Mesh(new CircleGeometry(0.022, 20), flashMaterial);
    flash.position.set(profile.camera.flash[0], profile.camera.flash[1], plateFront + 0.0006);
    rearCamera.add(flash);
  }

  const raycaster = new Raycaster();
  const pointer = new Vector2();
  const local = new Vector3();
  display.geometry.computeBoundingBox();
  const planeZ = display.position.z + (display.geometry.boundingBox?.max.z ?? 0);
  const plane = new Plane(new Vector3(0, 0, 1), -planeZ);
  const invMatrix = new Matrix4();

  const screenPoint = (x: number, y: number, camera: Camera, captured = false) => {
    root.updateWorldMatrix(true, true);
    camera.updateMatrixWorld(true);
    pointer.set(x * 2 - 1, 1 - y * 2);
    raycaster.setFromCamera(pointer, camera);
    if (!captured) {
      const hit = raycaster.intersectObject(display, false)[0];
      if (!hit) return null;
      local.copy(hit.point);
      root.worldToLocal(local);
    } else {
      invMatrix.copy(root.matrixWorld).invert();
      const ray = raycaster.ray.clone().applyMatrix4(invMatrix);
      if (!ray.intersectPlane(plane, local)) return null;
    }
    const u = Math.min(1, Math.max(0, (local.x + screenWidth / 2) / screenWidth));
    const v = Math.min(1, Math.max(0, (local.y + screenHeight / 2) / screenHeight));
    return { x: u, y: 1 - v };
  };

  return {
    root,
    width,
    height,
    screenPoint,
    setTexture(next: Texture) {
      screenMaterial.map = next;
    },
    dispose() {
      root.traverse(obj => {
        if (obj instanceof Mesh) obj.geometry.dispose();
      });
      for (const material of materials) material.dispose();
    },
  };
}

export interface PhoneViewerHandle {
  frameUpdated(): void;
  setPaneVisible(visible: boolean): void;
  resize(width: number, height: number, pixelRatio: number): void;
  screenPoint(x: number, y: number, captured?: boolean): { x: number; y: number } | null;
  orbit(deltaX: number, deltaY: number): void;
  setInteractionActive(active: boolean, mode: 'touch' | 'orbit'): void;
  resetPose(): void;
  dispose(): void;
}

export function createPhoneViewer(options: {
  canvas: HTMLCanvasElement;
  source: HTMLCanvasElement;
  platform: 'ios' | 'android';
  deviceName: string;
  onUnavailable: () => void;
}): PhoneViewerHandle {
  const renderer = new WebGLRenderer({
    canvas: options.canvas,
    alpha: true,
    antialias: true,
    powerPreference: 'low-power',
  });
  renderer.outputColorSpace = SRGBColorSpace;

  const makeTexture = () => {
    const tex = new CanvasTexture(options.source);
    tex.colorSpace = SRGBColorSpace;
    tex.minFilter = LinearFilter;
    tex.magFilter = LinearFilter;
    tex.generateMipmaps = false;
    return tex;
  };

  let texture = makeTexture();
  let texWidth = options.source.width;
  let texHeight = options.source.height;
  const currentAspect = () => (options.source.width > 0 && options.source.height > 0 ? options.source.width / options.source.height : 9 / 19.5);
  let aspect = currentAspect();
  let profile = resolveDeviceShape(options.platform, options.deviceName, Math.min(aspect, 1 / aspect));

  const scene = new Scene();
  const camera = new PerspectiveCamera(32, 1, 0.1, 30);
  camera.position.z = 5.5;

  const ambient = new AmbientLight(0xffffff, 2.3);
  const key = new DirectionalLight(0xeef3ff, 4.8);
  key.position.set(-3, 4, 5);
  const rim = new DirectionalLight(0xffffff, 4.2);
  rim.position.set(3.5, 1.2, -3);
  const fill = new DirectionalLight(0x9fb0d8, 2.1);
  fill.position.set(-2.5, -2, -4);
  scene.add(ambient, key, rim, fill);

  let phone = buildPhoneScene(texture, aspect, profile);
  scene.add(phone.root);

  let disposed = false;
  const rest = new Quaternion().setFromEuler(phone.root.rotation);
  const subtleTilt = new Quaternion().setFromAxisAngle(Y_AXIS, -0.09).multiply(rest);
  const motion = createMotion();
  motion.setPose(subtleTilt, performance.now(), true);
  // Gently ease straight forward on mount for a crisp tactile entrance.
  motion.reset(rest, performance.now());

  const framing = createFraming();
  const motionPreference = globalThis.matchMedia?.('(prefers-reduced-motion: reduce)');
  if (motionPreference?.matches) motion.setPose(rest, performance.now(), true);

  let viewport = { width: 0, height: 0, pixelRatio: 1 };
  let buffer = { width: 0, height: 0, pixelRatio: 0 };
  let rafId: number | null = null;
  let paneVisible = true;
  let pendingTexture = false;
  const phoneBounds = new Box3();
  const positionCamera = () => {
    camera.position.set(framing.center.x, framing.center.y, framing.distance());
    camera.lookAt(framing.center.x, framing.center.y, 0);
  };

  const fit = (immediate = false) => {
    if (!viewport.width || !viewport.height) return;
    const nextAspect = viewport.width / viewport.height;
    if (camera.aspect !== nextAspect) {
      camera.aspect = nextAspect;
      camera.updateProjectionMatrix();
    }
    phone.root.updateMatrixWorld(true);
    framing.setBounds(
      phoneBounds.setFromObject(phone.root),
      (camera.fov * Math.PI) / 360,
      camera.aspect,
      performance.now(),
      immediate,
    );
    positionCamera();
  };

  const render = () => {
    rafId = null;
    if (disposed || !paneVisible || !isAppVisible() || !viewport.width || !viewport.height) return;
    try {
      if (pendingTexture) {
        pendingTexture = false;
        syncDimensions();
        texture.needsUpdate = true;
      }
      if (buffer.width !== viewport.width || buffer.height !== viewport.height || buffer.pixelRatio !== viewport.pixelRatio) {
        renderer.setDrawingBufferSize(viewport.width, viewport.height, viewport.pixelRatio);
        buffer = viewport;
      }
      const now = performance.now();
      const reduce = motionPreference?.matches ?? false;
      if (motion.advance(now, reduce)) {
        phone.root.quaternion.copy(motion.rotation);
        fit(reduce);
      }
      // A video frame alone changes neither the camera nor the projection.
      if (framing.advance(now, reduce)) positionCamera();
      renderer.render(scene, camera);
      if (motion.needsFrame() || framing.needsFrame()) invalidate();
    } catch {
      options.onUnavailable();
    }
  };

  const invalidate = () => {
    if (disposed || !paneVisible || rafId !== null || !isAppVisible()) return;
    rafId = requestAnimationFrame(render);
  };

  const syncDimensions = () => {
    const nextAspect = currentAspect();
    const resized = texWidth !== options.source.width || texHeight !== options.source.height;
    if (resized) {
      const old = texture;
      texture = makeTexture();
      texWidth = options.source.width;
      texHeight = options.source.height;
      phone.setTexture(texture);
      old.dispose();
    }
    if (Math.abs(nextAspect - aspect) > 0.01) {
      aspect = nextAspect;
      profile = resolveDeviceShape(options.platform, options.deviceName, Math.min(aspect, 1 / aspect));
      scene.remove(phone.root);
      phone.dispose();
      phone = buildPhoneScene(texture, aspect, profile);
      phone.root.quaternion.copy(motion.rotation);
      scene.add(phone.root);
      fit(true);
    }
  };

  const contextLost = (event: Event) => {
    event.preventDefault();
    options.onUnavailable();
  };
  options.canvas.addEventListener('webglcontextlost', contextLost);
  phone.root.quaternion.copy(motion.rotation);

  const updateFrame = () => {
    if (disposed || !paneVisible || !isAppVisible()) return;
    // The source canvas also feeds PiP and recording. Coalesce only the
    // secondary WebGL upload when several decoded frames arrive together.
    pendingTexture = true;
    invalidate();
  };
  const syncVisibility = () => {
    if (paneVisible && isAppVisible()) updateFrame();
    else if (rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
  };
  const stopVisibility = subscribeAppVisibility(syncVisibility);

  return {
    frameUpdated: updateFrame,
    setPaneVisible(visible) {
      if (disposed || paneVisible === visible) return;
      paneVisible = visible;
      syncVisibility();
    },
    resize(width, height, pixelRatio) {
      if (disposed || width <= 0 || height <= 0 || !Number.isFinite(width + height + pixelRatio)) return;
      const ratio = Math.min(2, Math.max(1, pixelRatio));
      if (viewport.width === width && viewport.height === height && viewport.pixelRatio === ratio) return;
      viewport = { width, height, pixelRatio: ratio };
      fit(true);
      invalidate();
    },
    screenPoint(x, y, captured = false) {
      if (disposed) return null;
      phone.root.quaternion.copy(motion.rotation);
      return phone.screenPoint(x, y, camera, captured);
    },
    orbit(deltaX, deltaY) {
      if (disposed) return;
      motion.orbit(deltaX * viewport.width, deltaY * viewport.height, performance.now());
      invalidate();
    },
    setInteractionActive(active, mode) {
      if (disposed) return;
      const now = performance.now();
      if (mode === 'orbit') motion.dragActive(active, now);
      else {
        motion.hold(active, now);
        framing.hold(active, now);
      }
      invalidate();
    },
    resetPose() {
      if (disposed) return;
      motion.reset(rest, performance.now());
      invalidate();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      stopVisibility();
      if (rafId !== null) cancelAnimationFrame(rafId);
      options.canvas.removeEventListener('webglcontextlost', contextLost);
      scene.remove(phone.root);
      phone.dispose();
      texture.dispose();
      renderer.dispose();
      renderer.forceContextLoss();
    },
  };
}
