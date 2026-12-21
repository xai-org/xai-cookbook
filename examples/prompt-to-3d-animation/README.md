---
title: Prompt to 3D Animation
seo_title: "AI Motion Capture: Text to 3D Animation with Grok Imagine"
description: Type a move, have Grok Imagine film a person doing it, find the pose in every frame in the browser, and download it on a rigged 3D character as a GLB.
type: app
level: intermediate
languages: [typescript]
capabilities: [structured-output, streaming, reasoning, video-generation, image-generation, image-understanding]
models: [grok-4.7, grok-imagine-video-1.5, grok-imagine-video-1.5-lite, grok-imagine-image-2.0]
env: [XAI_API_KEY]
icon: person
authors: [nirholas]
date: 2026-12-18
---

# Prompt to 3D Animation

This app turns a few words, like "a victory dance" or "a zombie walk", into an animated 3D character you can drop into a game engine or a three.js scene. It shows how to use Grok Imagine as a motion-capture studio: Grok writes a video prompt made for capture, Grok Imagine films a person doing the move, pose estimation in the browser finds the skeleton in every frame, and the motion goes onto a rigged character. Then Grok looks at the video and the animation side by side and says whether they match.

Animation is one of the slowest and most expensive parts of making a game. Here a clip costs about as much as a few seconds of video. You download it as an animated GLB, with a BVH of the skeleton for other animation tools.

## What you'll learn

- Plan a video for a downstream task with structured output: a prompt tuned for capture, the clip's length, whether it loops, and its key poses, checked against a schema before anything uses it
- Film with Grok Imagine text-to-video, or draw a reference picture first and animate it with image-to-video
- Poll a video job for its progress and download the result before its URL expires
- Use Grok as a judge: send one image of the video and the animation side by side, get a structured verdict with a score per body part and named problems, and retry once with a better prompt when it fails
- Keep the API key on a small Node server, stream each step to the page with server-sent events, and add up what each call cost
- Run MediaPipe pose estimation on every frame in Web Workers, clean up the motion, and retarget it onto any humanoid rig as bone rotations

## Run it

You need Node.js 22.13 or later and an xAI API key. Every run is billed to that key (see the cost table below). Put the key in `.env` at the root of the repository as `XAI_API_KEY=your-key`, or export `XAI_API_KEY` in your shell. The root is three folders above `typescript/`: the npm scripts pass `--env-file-if-exists=../../../.env` to Node, so a `.env` in `typescript/` or anywhere else is ignored. If no key is set, the server says so when it starts, with the full path it reads.

```bash
cd examples/prompt-to-3d-animation/typescript
npm install
npm run web                 # or PORT=3001 npm run web
```

The server listens on 127.0.0.1, port 3000, or the port in `PORT`. If the port is taken, it says so and suggests `PORT=`. The first start downloads MediaPipe's pose model (30 MB) into `models/` and checks its checksum. Open http://localhost:3000, type a move or click one of the samples, and click **Animate**. The page works like a notebook. Each step appears as a cell as it runs: the plan, with Grok's reasoning and the video prompt it wrote; the filming, with its progress; the capture, frame by frame; the motion's numbers; and the check, with the frames Grok compared and its verdict. When it's done, the video and the 3D character play side by side on the right, in step. For a loop, the player shows only the stretch of the video the loop was cut from. Drag the 3D view to orbit it, and drag the slider to scrub both. **Download GLB** saves the animation on the character, and the files are also saved to `output/<move>/`. **Stop** stops the run at any point, but a video that has started still renders and is billed, because the API can't cancel one.

While the capture runs, the video panel already plays the filmed clip, and the log follows the step that's running.

The run is done when the **Export** cell turns green and says *Saved*: the video and the 3D character then play side by side, the check's verdict is under them, **Download GLB**, **BVH**, **Video** and **Report** appear, and the line under the buttons names the folder the files were saved to.

Only one person's motion can be captured. The plan step checks the move first: an animal ("a cat jumping"), a vehicle, an object or a group stops there with a message, before any video is paid for, and so does a move Grok won't film, such as graphic violence. Either way the message says what the plan cost, about a cent. "A person pouncing like a cat" is fine.

Under **Options** you can describe how the move is performed, set the length, choose image-to-video or the cheaper `grok-imagine-video-1.5-lite` model, make the clip loop or play once, and take the travel out of the motion so the character moves on the spot, centered (**Travel: In place**, which applies to both the GLB and the BVH). You can also load your own GLB or VRM humanoid to get the motion on it instead of the mannequin, or capture a video of your own instead of filming one. **Retry once if the check fails** is off by default, because a retake bills a second video; next to it the page shows what that video would add.

To make an animation from the terminal instead, pass the move. Terminal mode reads the video in headless Chromium, which you install once with Playwright. On Linux, add `--with-deps` to also install the system libraries Chromium needs (it uses `sudo apt-get`); without them Chromium fails to start with a missing-library error. `npm test` needs the same browser.

```bash
npx playwright-core install chromium               # macOS and Windows
npx playwright-core install --with-deps chromium   # Linux
npm start -- "a zombie walk"
npm start -- "a zombie walk" --style "slow and stiff" --lite --in-place
npm start -- "my dance" --video ./my-dance.mp4 --character ./my-character.vrm
```

`npm start` with no move prints the usage and exits without calling the API; `npm start -- --demo` runs the sample move, "a victory dance", which is billed like any run. `--retry` lets a failed check film one more take. A run in the terminal is done when it prints `Saved to <full path>/output/<move>/: ...` and `Total cost: $...`. `npm start -- --help` lists the options. Both versions save `output/<move>/<move>.glb`, `<move>.bvh`, `video.mp4`, `check.png` (the frames Grok compared), and `report.json`, with each step's settings, what it cost, and the verdict, plus each take's own video. A second run of the same move goes to `output/<move>-2/`, so nothing is overwritten.

If the check can't run, the animation is still saved, unchecked. If a retry fails, the first take is kept. With the retry on, if the capture refuses the first take because it lost the body ("Pose tracking lost the full body in N% of frames", which mostly happens when the body leaves the picture), that take is filmed once more with the framing rules repeated, before any check is paid for; that uses the run's one retry, and `report.json` says why under `refilmed`.

A run films one clip of 5 to 8 seconds and, only when the retry is on and the check fails or the capture loses the body, one more, never more. Almost all of the cost is the video, at 720p:

| Video model | Billed per second | 5 s clip | One-take run (plan + clip + check) | Measured |
| --- | --- | --- | --- | --- |
| `grok-imagine-video-1.5` (default) | $0.14 | $0.70 | $0.76 (5 s); $0.88 to $1.20 (6 to 8 s) | 3 runs, 2026-12-21; 8 runs, 2026-12-19 |
| `grok-imagine-video-1.5-lite` (`--lite`) | $0.03 | $0.15 | about $0.19 to $0.22 | 8 runs, 2026-12-19, plus the two looks added since |

The plan costs about $0.006 to $0.03, and the check about $0.02 to $0.06 for its three looks (`grok-4.7`, from the API's `cost_usd`). Reference mode adds $0.04 for the picture, and lite billed $0.16 rather than $0.15 for a 5-second clip made from a picture. A run that films a second take costs about twice as much: $1.44 to $1.48 for two 5-second takes on the default model, and $0.36 (text) to $0.49 (reference) on lite. The page and the terminal show what each run actually cost, from the API's own figures, and `report.json` keeps them.

Filming (render plus download) took 18 to 25 seconds on lite and about 35 seconds on the default model. Most of a run's time is finding the pose, which runs on the GPU when the browser has one. We only measured the CPU path, with no GPU: on an 8-core machine, 0.3 to 1.1 seconds a frame, so a one-take run of a 5-second clip took 1.6 to 2.8 minutes end to end, and a two-take run 5.2 to 6.7 minutes; on a shared 4-core machine, 1.2 to 2 seconds a frame, so 4 to 7.5 minutes for a 6- to 8-second clip. On 2026-12-21, on an 8-core machine busy with other work, the three runs above took 8.3, 4.4 and 4.2 minutes. The very first run also downloads the pose model, which took about 3.5 minutes here.

## How it works

The Grok steps are in `src/animation.ts`:

1. `planShot()` streams a shot plan from `grok-4.7` as structured output. The system prompt asks for what pose estimation needs: one person, the whole body in frame from head to feet (at the top of a jump too, so a flip or a high jump is framed with the person at half the picture's height), a static shot that never follows the person, nobody else (a fight move is shadowboxed alone), a plain evenly lit room, fitted clothes that contrast with the background, and the view that shows the move best. The plan also says how long the clip is, whether it should loop, and its key poses. `toJson()` checks it with `checkPlan()` from `src/schemas.ts`, which rejects a malformed plan and clamps the numbers, because model output is never trusted as is.
2. `filmMove()` starts the video with `client.videos.generate()`, at 720p for the plan's length, and polls `client.videos.get()` every three seconds for its progress. In reference mode it first draws the performer standing in the start pose with `grok-imagine-image-2.0` and passes that picture as `image`, which makes it image-to-video. Pinning the first frame is meant to keep the body steadier; `LIVE_COMPARE=1 npm run test:live` films each sample move both ways so you can compare them on your own account. On our two live pairs (a victory dance and a zombie walk) both ways passed first time; image-to-video scored the same or a little higher (76 against 72, 85 and 85) and shook less (20 against 28 and 5 against 9 degrees a second), at $0.05 more a run. That's too few runs to call, so text to video stays the default: one call and no image cost. A refused prompt, a video that fails, and one that moderation blocks each get their own error. The video's URL is temporary, so it's downloaded right away, through `downloadMedia()` in `src/media.ts`, which only follows https URLs that don't resolve to a private network.
3. `judgeMotion()` sends one image, moments of the video each next to the same moment of the mannequin seen from the same camera, along with the measured noise and foot slide, which stills can't show. Both pictures are cropped to the person, and the mannequin stands where the person stands, in front of a wall and with a patch of shade on the floor, so you can see when it's in the air. It asks for a score per body part, a list of problems from a fixed set (swapped limbs, wrong facing, a wrong pose, jitter, sliding feet, floating, a cropped body), an overall score, and, when the score is under 60, a better video prompt. It judges the capture, not the performance: the mannequin should copy the video even when the person throws the wrong punch. In a side view a vision model can't reliably tell the near arm from the far one, so each render is labeled with how the mannequin stands to the camera (which side is nearer, facing it, or at an angle), measured in the 3D scene, and the prompt says to compare near with near. Reasoning effort is low, because the picture says where to look.
4. `checkTake()` decides what a verdict costs you. Judging the same image twice can disagree: over five looks each at good captures, about one look in five was far off, scoring 18 where the others gave 68 to 84, or finding "swapped limbs" where nothing was swapped. So Grok looks at each take three times at once, and the middle verdict counts. One stray look can neither fail a good take, which would pay for a new video, nor pass a bad one. The page, the terminal and `report.json` show all three scores. Only a low score films again: swapped limbs or the wrong facing on an otherwise good take come from the capture, and a new video wouldn't fix them.

The capture and the motion run in the browser, in `public/motion/`, as plain JavaScript modules, so the page needs no build step:

1. `public/capture/capture.js` reads every frame of the clip from a `<video>` element and hands it to MediaPipe Pose Landmarker (the heavy model) in a Web Worker, which returns 33 landmarks in the picture and 33 in meters around the hips. With a GPU it runs on the GPU. Without one, the clip is split into stretches that several workers read at once.
2. `landmarks.js` turns those into one steady track of joints in meters. MediaPipe's two sets disagree: the picture's landmarks sit on the person, while the 3D ones are up to 16 degrees off in an arm's direction. So left-right and up-down come from the picture, and only the depth comes from the 3D set. For a few frames of a fast move the model can also see the body back to front, which swaps every left and right joint and spins the character for an instant; `fixTurns()` finds those frames, because reading them the other way round fits the frames on both sides, and turns them back. Short gaps are filled, and each joint is smoothed by fitting a short curve through the frames around it, which takes out shake without cutting off the end of a punch. The hips' position comes from the picture too: how big the body looks gives its distance from the camera.
3. `retarget.js` turns the joints into bone rotations. For each bone it builds a full orientation from two directions, the bone itself and the axis its joint bends around (the elbow's or the knee's), measures the same on the character in its rest pose, and rotates the bone by the difference. That keeps each limb's twist, works on any humanoid in any rest pose, and never stretches a bone. When an arm or a leg is nearly straight, that axis can't be seen, so it's carried over from the frames where it can. MediaPipe has no landmarks between the hips and the shoulders, so a rounded back is worked out from how far the head hangs forward. It also finds the floor from where the feet rest.
4. `cleanup.js` works on the character's own feet, because its legs aren't the performer's. It finds the frames where a foot is planted, moves the hips so a planted foot stays where it landed, bends the leg with two-bone IK to pin it exactly, rolls from the heel to the toes, eases in and out of each plant over 0.2 seconds so the leg doesn't snap, and keeps feet out of the floor. It also measures the noise the check is told about: how far each frame strays from a smooth curve through its neighbors, in degrees a second, so a fast punch doesn't count as shake. For a move that loops, it finds the stretch that repeats best and blends the end into the start. The travel goes on the root bone above the hips, which is what game engines read as root motion; a rig without one keeps it on the hips.
5. `rig.js` finds the humanoid bones in a character, from a VRM file's own list or by name: Mixamo, Unreal, Blender, VRoid, and plain names all work. `mannequin.js` builds the bundled character in code: a jointed mannequin with its left side blue and its right side orange, so a swapped limb is easy to spot.
6. `render.js` renders the mannequin from the video's camera for the check, labeling each render with the side nearer the camera, and `export.js` writes the clip, named after the move, as a GLB with `GLTFExporter` and as a BVH. A BVH stores angles, which can jump when a joint reaches 90 degrees in the wrong channel, so each joint uses the channel order that jumps least.

`src/server.ts` is a small `node:http` server. It runs the Grok steps for the page and streams their progress as server-sent events, takes the contact sheet the page renders for the check, and saves what the page exports next to the video. It keeps count of retries and checks, so the page can't ask for more, and it only answers requests from its own page on localhost: other hosts are refused, and the API steps need a token the server writes into the page. `src/index.ts` and `src/pipeline.ts` do the same run in the terminal, with `src/capture.ts` running the browser code in headless Chromium.

## What works and what doesn't

On 2026-12-21 we filmed and captured 14 Grok Imagine clips (5 on the default model, 9 on lite): zombie walks, a victory dance, a jab-cross, a star jump, a walk on the spot, boxing in a three-quarter view, and five backflips. Every clip was tracked in at least 99% of its frames, though feet touched or crossed the edge of the picture for a moment in the jab-cross and two of the flips. The last three runs went through the finished app on the default model:

| Move | Three looks | Verdict | Full body found | Noise | Foot slide | Cost |
| --- | --- | --- | --- | --- | --- | --- |
| A slow zombie walk, looping, in place (8 s, web page) | 65, 72, 82 | 72, passes | 100% | 2°/s | 0.02 cm a frame | $1.17 |
| A victory dance (5 s, terminal) | 62, 88, 92 | 88, passes | 100% | 8°/s | 0.02 cm a frame | $0.76 |
| A backflip (6 s, terminal) | 42, 50, 66 | 50, fails | 99% | 3°/s | 0.03 cm a frame | $0.88 |

The backflip fails the check, but the mannequin matches the person in all six moments of its check image. That's the judge, not the capture (see below). The GLBs have no errors in the Khronos glTF validator (the `gltf-validator` npm package, a JavaScript library with no command line: call `validateBytes()` from Node) and one warning, a skinned mesh that isn't a root node, which three.js and Blender ignore. The loop's last frame is its first, and in place the hips stay within 2 cm of the middle.

What works:

- **Steps, stances, dances, punches, sitting and jumps** match moment by moment, with the arms on the right sides.
- **Fast arms.** The same captures, solved with the code before and after the fixes, went from 29 to 8 degrees a second of noise on a victory dance, 36 to 10 on a jab-cross and 101 to 6 on a star jump. The jump was that bad because the pose model saw the body back to front in six frames.
- **A dropped head and a rounded back** carry over. The back is worked out from how far the head hangs forward, so a back that's rounded with the head held up still comes out straight.
- **Three-quarter views.** The pose model turned the shoulders up to 11 degrees too far. Their width gives it away, because it can't change: it came out as 31 cm from the front and 40 cm when turned. `evenShoulders()` in `landmarks.js` finds the one factor that evens it out, and it's now 31 to 32 cm all the way round.
- **Flips** are captured, upside down included. All five were tracked in at least 99% of frames, and the four that we compared by eye while they were in the air follow the person all the way round. Flips used to be refused because a frame counted as lost when the model wasn't sure of either knee, which happens with pale trousers against a pale wall even when the person stands still. The plan now also spells out the flip and frames it smaller. Before that, the default model once filmed a back handspring that stopped halfway.

What to watch for:

- **The check can't score flips.** The same good backflip got anything from 28 to 82. Go by the side-by-side view, and leave **Retry once if the check fails** off, or it may pay for a video you don't need.
- **Single looks still disagree** by 20 points or more, which is why the middle of three counts. A pass is good evidence, and a fail is a reason to look for yourself.
- **The check misses a body facing the wrong way when its outline is the same.** We flipped the depth of a three-quarter capture on purpose, so the mannequin faced away from the camera, and it still passed (86). Swapped arms are caught: that control failed every time.
- **The view isn't always the one asked for.** The lite model filmed a "three-quarter" walk from the front.
- **Fast punches keep a little shake** (about 10 degrees a second), and hands have no fingers.

We also ran the capture on 13 real videos of people from Wikimedia Commons, before these fixes. Only three came out usable as they were, because most broke the rules the shot plan gives Imagine: other people in view (the pose jumped to a bystander), a panning camera, a small performer, a body that leaves the frame, or equipment that hides the legs. That's what the plan is for, and it's why your own videos, under **Options**, work best when they follow the same rules.

When Grok does score a take low and the retry is on, the app films one more take with a better prompt.

## Tests

`npm test` runs the unit tests (filters, retargeting with known poses, the schemas, the BVH and GLB writers, the URL and path checks), then the whole pipeline and the page end to end against a mock of the API in `test/mock-grok.ts`, with real pose estimation on the clips in `test/fixtures/`. `npm run test:live` runs the sample moves against the real API, keeping a running total of what it spent and stopping before it could pass $15 (`LIVE_CAP_USD`); `LIVE_COMPARE=1` films each move both ways. `npm run typecheck` checks the TypeScript and the browser code's JSDoc types.

The fixture clips are from Wikimedia Commons; see `NOTICE` for their licenses.
