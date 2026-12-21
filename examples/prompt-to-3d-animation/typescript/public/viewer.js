// The 3D half of the player: the character playing its clip, on a floor, with a camera you can orbit.
// The page drives its time from the video, so the two stay in step when you play or scrub.
import { AnimationMixer, Color, DirectionalLight, GridHelper, HemisphereLight, Mesh, MeshStandardMaterial, PerspectiveCamera, PlaneGeometry, Scene, Vector3, WebGLRenderer } from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";

export class Viewer {
  /** @param {HTMLElement} container */
  constructor(container) {
    this.container = container;
    this.renderer = new WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
    this.renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1));
    this.renderer.domElement.setAttribute("aria-label", "3D view of the character. Drag to orbit, scroll to zoom.");
    this.renderer.domElement.setAttribute("role", "img");
    this.renderer.domElement.tabIndex = 0;
    container.append(this.renderer.domElement);
    this.scene = new Scene();
    this.scene.background = new Color(0xf2f1ef);
    this.scene.add(new HemisphereLight(0xffffff, 0x8d8d8d, 1.7));
    const sun = new DirectionalLight(0xffffff, 2.2);
    sun.position.set(2, 5, 3);
    this.scene.add(sun);
    const floor = new Mesh(new PlaneGeometry(30, 30), new MeshStandardMaterial({ color: 0xe9e8e5, roughness: 1 }));
    floor.rotation.x = -Math.PI / 2;
    this.scene.add(floor);
    const grid = new GridHelper(30, 30, 0xc9c7c2, 0xd9d7d2);
    grid.position.y = 0.001;
    this.scene.add(grid);
    this.camera = new PerspectiveCamera(40, 16 / 9, 0.05, 100);
    this.camera.position.set(0, 1.4, 4.5);
    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.target.set(0, 0.9, 0);
    this.controls.addEventListener("change", () => this.render());
    // Arrow keys orbit too, once the view has focus.
    this.renderer.domElement.addEventListener("keydown", (event) => this.key(event));
    /** @type {import("three").Object3D | null} */
    this.model = null;
    /** @type {AnimationMixer | null} */
    this.mixer = null;
    this.duration = 0;
    new ResizeObserver(() => this.resize()).observe(container);
    this.resize();
  }

  /**
   * Shows a character playing a clip, seen from `view` (a camera position and the point it looks at).
   * @param {import("three").Object3D} model @param {import("three").AnimationClip} clip
   * @param {{ position: Vector3, target: Vector3 }} [view]
   */
  show(model, clip, view) {
    this.clear();
    this.model = model;
    this.scene.add(model);
    this.mixer = new AnimationMixer(model);
    this.mixer.clipAction(clip).play();
    this.duration = clip.duration;
    if (view) {
      this.camera.position.copy(view.position);
      this.controls.target.copy(view.target);
      this.controls.update();
    }
    this.setTime(0);
  }

  clear() {
    if (this.mixer && this.model) {
      this.mixer.stopAllAction();
      this.mixer.uncacheRoot(this.model);
    }
    if (this.model) this.scene.remove(this.model);
    this.model = null;
    this.mixer = null;
    this.render();
  }

  /** @param {number} seconds */
  setTime(seconds) {
    if (!this.mixer) return;
    this.mixer.setTime(Math.min(Math.max(0, seconds), this.duration));
    this.render();
  }

  render() {
    this.renderer.render(this.scene, this.camera);
  }

  resize() {
    const { clientWidth: w, clientHeight: h } = this.container;
    if (!w || !h) return;
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.render();
  }

  /** @param {KeyboardEvent} event */
  key(event) {
    const step = { ArrowLeft: [0.15, 0], ArrowRight: [-0.15, 0], ArrowUp: [0, 0.1], ArrowDown: [0, -0.1] }[event.key];
    if (!step) return;
    event.preventDefault();
    const offset = this.camera.position.clone().sub(this.controls.target);
    offset.applyAxisAngle(new Vector3(0, 1, 0), step[0]);
    this.camera.position.copy(this.controls.target).add(offset);
    this.camera.position.y = Math.max(0.2, this.camera.position.y + step[1]);
    this.controls.update();
  }
}
