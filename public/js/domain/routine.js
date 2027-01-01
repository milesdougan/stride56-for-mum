/**
 * Stride50 — Canonical 7-Day Masters Female Runner Routine & 24-Movement Catalog.
 *
 * Pure ES module shared seamlessly across browser PWA, Node HTTP server, and
 * node:test unit suites with zero DOM or Node-only dependencies.
 */

function deepFreeze(value) {
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (!Object.isFrozen(value)) {
    Object.freeze(value);
  }
  for (const key of Object.keys(value)) {
    deepFreeze(value[key]);
  }
  return value;
}

export const VALID_CATEGORIES = Object.freeze([
  "running",
  "strength",
  "core",
  "balance",
  "yoga",
  "warmup",
  "cooldown",
  "rest"
]);

export const ATHLETE_PROFILE = deepFreeze({
  name: "Masters Runner Plan",
  sex: "female",
  goalDistances: ["Half Marathon", "Marathon"],
  weeklyPillars: [
    "Polarized Distance Running",
    "Bone-Density & Tendon Strength",
    "Anti-Rotation Runner's Core",
    "Balance & Coordination",
    "Restorative Runner's Yoga",
    "Scheduled Rest Days"
  ],
  coachNotes: [
    "Strength sessions (Mon & Thu) are spaced 72 hours apart and 48+ hours before Saturday's Long Run to optimize hip/spine bone mineral density and Achilles tendon remodeling.",
    "Aim for 25–35 g of protein within 60 minutes after strength and long runs to overcome anabolic resistance, plus electrolytes on runs longer than 45 minutes.",
    "Keep easy runs genuinely conversational (Zone 2, RPE 3–4); follow a 2:1 or 3:1 deload rhythm (reduce weekly volume 25–30% every 3rd or 4th week) across half-marathon and marathon build blocks.",
    "All core training is spine-neutral (zero loaded spinal flexion crunches) to protect lumbar bone density; consult a clinician for any sharp joint, tendon, or bone-stress pain."
  ]
});

function buildMovement(spec) {
  return {
    slug: spec.slug,
    title: spec.title,
    category: spec.category,
    targetMuscles: spec.targetMuscles,
    equipment: spec.equipment,
    formCues: spec.formCues,
    jointFriendlyMod: spec.jointFriendlyMod,
    progression: spec.progression,
    videoUrl: `/videos/${spec.slug}.mp4`,
    posterUrl: `/videos/posters/${spec.slug}.png`,
    loopSeconds: spec.loopSeconds
  };
}

export const MOVEMENT_CATALOG = deepFreeze([
  buildMovement({
    slug: "dynamic-leg-swings",
    title: "Dynamic Leg Swings & Ankle Mobilization",
    category: "warmup",
    targetMuscles: "Hip flexors, hamstrings, ankle joint capsule",
    equipment: "Wall or chair support",
    formCues: [
      "Place light fingertips on the wall and stand tall with neutral ribs.",
      "Swing the free leg smoothly forward and back without rounding your low back.",
      "Finish with gentle ankle rocks and slow ankle circles in both directions."
    ],
    jointFriendlyMod:
      "Keep swings to a smaller, pain-free pendulum arc if hips or hamstrings feel stiff.",
    progression:
      "Add 10 controlled lateral cross-body swings per leg to wake up adductors and glute medius.",
    loopSeconds: 4.5
  }),
  buildMovement({
    slug: "a-march-skip",
    title: "A-March to Elastic A-Skip Coordination",
    category: "balance",
    targetMuscles: "Hip flexors, glutes, calves, neuromuscular cadence",
    equipment: "None (flat ground)",
    formCues: [
      "Hold tall upright posture with eyes forward—avoid leaning backward.",
      "Drive knee cleanly to hip height with toes pulled up (ankle dorsiflexed).",
      "Strike softly on the midfoot directly beneath your hips with opposite 90-degree arm drive."
    ],
    jointFriendlyMod:
      "Perform crisp brisk A-Marches with zero hop impact to keep tendon load gentle.",
    progression: "Progress to elastic rhythmic A-Skips with snappy ground contact.",
    loopSeconds: 4.0
  }),
  buildMovement({
    slug: "easy-base-run",
    title: "Easy Conversational Base Run (Zone 2)",
    category: "running",
    targetMuscles: "Aerobic cardiovascular system, slow-twitch endurance fibers",
    equipment: "Running shoes",
    formCues: [
      "Keep jaw relaxed, shoulders dropped, and arms swinging compactly at 90 degrees.",
      "Use a quick, light cadence (~170–178 spm) landing softly underneath your center of mass.",
      "Maintain full-sentence conversational breathing (3 steps inhale, 3 steps exhale)."
    ],
    jointFriendlyMod:
      "Use run-walk intervals (e.g., 4 min easy jog / 1 min brisk walk) to keep heart rate in Zone 2.",
    progression:
      "Extend easy run duration by 5 minutes per week during half-marathon or marathon build phases.",
    loopSeconds: 4.0
  }),
  buildMovement({
    slug: "tempo-stride-run",
    title: "Controlled Tempo & Form Strides",
    category: "running",
    targetMuscles: "Lactate threshold, glutes, hamstrings, running economy",
    equipment: "Running shoes",
    formCues: [
      "Lean slightly forward from the ankles—never hinging from the waist.",
      "Drive elbows actively backward to unlock fuller hip extension and glute propulsion.",
      "Keep turnover smooth, rhythmic, and relaxed without clenching fists or straining."
    ],
    jointFriendlyMod:
      "Run strictly by effort (RPE 6.5, comfortably hard) on a flat, predictable surface.",
    progression:
      "Extend tempo cruise intervals to 7–8 minutes once 3×6 min feels controlled.",
    loopSeconds: 4.0
  }),
  buildMovement({
    slug: "long-run-endurance",
    title: "Long-Distance Endurance & Fueling Rhythm",
    category: "running",
    targetMuscles: "Aerobic endurance, fat oxidation, marathon postural stamina",
    equipment: "Running shoes, hydration flask",
    formCues: [
      "Keep ribs stacked tall over pelvis even as fatigue builds in later miles.",
      "Start 20–30 sec/km slower than feels tempting so aerobic efficiency holds steady.",
      "Use each scheduled 60s walk break to sip electrolytes, fuel early, and reset tall posture."
    ],
    jointFriendlyMod:
      "Scale to 4×15 min blocks with 90s walk-and-fuel breaks during recovery or base weeks.",
    progression:
      "Build toward 5×20–22 min blocks during peak marathon weeks (never jump >10% week-to-week).",
    loopSeconds: 5.5
  }),
  buildMovement({
    slug: "standing-calf-cooldown",
    title: "Standing Calf, Soleus & Hip Decompression",
    category: "cooldown",
    targetMuscles: "Gastrocnemius, soleus, Achilles tendon, hip flexors",
    equipment: "Wall or tree",
    formCues: [
      "Take a split stance facing a wall and gently press your straight back heel down (gastrocnemius).",
      "Soften and bend the back knee slightly while keeping the heel grounded (deep soleus).",
      "Add a subtle posterior pelvic tuck to open the front hip flexor without arching the low back."
    ],
    jointFriendlyMod:
      "Use a shorter stride stance and lighter lean if the Achilles tendon feels tender.",
    progression:
      "Hold each straight-knee and bent-knee stretch for a calm 45–60 seconds per side.",
    loopSeconds: 5.5
  }),
  buildMovement({
    slug: "goblet-squat",
    title: "Dumbbell Goblet Squat",
    category: "strength",
    targetMuscles: "Quads, glutes, hip & lumbar spine bone mineral density",
    equipment: "1 dumbbell or kettlebell (6–14 kg)",
    formCues: [
      "Hold the dumbbell tightly against your sternum with elbows tucked down.",
      "Sit hips back and down over a slow 3-second lower with knees tracking over 2nd toes.",
      "Drive evenly through the whole foot and exhale smoothly as you stand tall."
    ],
    jointFriendlyMod:
      "Squat to a sturdy chair or bench (box squat) to keep knee flexion comfortable and controlled.",
    progression:
      "Increase dumbbell load gradually (2 kg jumps) or add a 2-second bottom pause for bone loading.",
    loopSeconds: 5.0
  }),
  buildMovement({
    slug: "single-leg-rdl",
    title: "Single-Leg Romanian Deadlift (SL-RDL)",
    category: "strength",
    targetMuscles: "Hamstrings, gluteus maximus, hip stabilizers, ankle balance",
    equipment: "1–2 dumbbells (4–10 kg) or bodyweight",
    formCues: [
      "Keep a soft 15-degree bend in the standing knee and skim the weight close to your shin.",
      "Hinge strictly at the hips while extending the rear leg straight back, keeping pelvis square to the floor.",
      "Squeeze the standing glute and drive through mid-foot to rise tall with a neutral spine."
    ],
    jointFriendlyMod:
      "Use a kickstand B-stance (back toe lightly touching the floor) to dial in hip-hinge mechanics safely.",
    progression:
      "Hold a heavier dumbbell in the contralateral (opposite) hand to challenge anti-rotation.",
    loopSeconds: 5.5
  }),
  buildMovement({
    slug: "reverse-lunge-knee-drive",
    title: "Reverse Lunge to Runner's Knee Drive",
    category: "strength",
    targetMuscles: "Quads, glutes, hip flexors, dynamic single-leg balance",
    equipment: "Bodyweight or light dumbbells",
    formCues: [
      "Step smoothly backward keeping your front shin vertical and torso tall.",
      "Lower your back knee gently toward a 90/90 hover above the mat without slamming down.",
      "Push forcefully through the front heel directly into a balanced single-leg runner's knee drive."
    ],
    jointFriendlyMod:
      "Touch a chair lightly for balance and perform static split squats without the knee drive.",
    progression:
      "Hold light dumbbells at your sides and pause 2 full seconds at the top knee-drive balance.",
    loopSeconds: 5.0
  }),
  buildMovement({
    slug: "glute-bridge-hip-thrust",
    title: "Loaded Glute Bridge / Hip Thrust",
    category: "strength",
    targetMuscles: "Gluteus maximus, hamstrings, posterior chain",
    equipment: "Mat + optional dumbbell across hips",
    formCues: [
      "Plant heels hip-width apart with ribs knitted gently down toward your pelvis.",
      "Drive through heels to lift hips into a straight shoulder-hip-knee line without overarching low back.",
      "Pause 2 seconds squeezing glutes firmly at the top, then lower slowly over 3 seconds."
    ],
    jointFriendlyMod:
      "Perform bodyweight-only floor bridges focusing on pure glute activation and rib control.",
    progression:
      "Progress to alternating single-leg bridge marches or shoulder-elevated hip thrusts on a bench.",
    loopSeconds: 5.0
  }),
  buildMovement({
    slug: "straight-leg-calf-raise",
    title: "Straight-Leg Single-Leg Calf Raise",
    category: "strength",
    targetMuscles: "Gastrocnemius, Achilles tendon, foot intrinsic muscles",
    equipment: "Low step or sturdy book + wall fingertips",
    formCues: [
      "Stand on one foot on a low step with a straight (non-hyperextended) knee and light wall fingertips.",
      "Rise smoothly straight up over the 1st and 2nd toes without letting your ankle roll outward.",
      "Pause 1 second at full height, then take a full 3-second slow eccentric lower back to neutral."
    ],
    jointFriendlyMod:
      "Rise up using both legs, then shift weight onto one foot for the 3-second slow single-leg lower.",
    progression:
      "Hold a dumbbell in the same-side hand to build higher Achilles tendon stiffness and capacity.",
    loopSeconds: 5.0
  }),
  buildMovement({
    slug: "bent-knee-soleus-raise",
    title: "Bent-Knee Soleus Calf Raise",
    category: "strength",
    targetMuscles: "Deep soleus muscle, lower Achilles tendon",
    equipment: "Wall balance or chair + optional dumbbell",
    formCues: [
      "Hold an athletic ~25–30 degree knee bend throughout the entire repetition—do not straighten at the top.",
      "Push heels vertically up onto the balls of your feet with light wall support.",
      "Lower slowly over 3 seconds to build deep soleus marathon shock absorption."
    ],
    jointFriendlyMod:
      "Perform seated on a sturdy chair with a dumbbell resting across your knees, lifting heels slowly.",
    progression:
      "Transition to single-leg standing bent-knee soleus raises holding a light dumbbell.",
    loopSeconds: 5.0
  }),
  buildMovement({
    slug: "banded-hip-abduction",
    title: "Banded Side-Lying Hip Abduction / Clamshell",
    category: "strength",
    targetMuscles: "Gluteus medius, lateral hip & pelvic stabilizers",
    equipment: "Light/medium fabric mini-band above knees",
    formCues: [
      "Lie on your side with hips stacked strictly vertical—do not let the top hip roll backward.",
      "Lift the top leg smoothly against band tension, leading slightly with the heel (or open clamshell knee).",
      "Hold 2 full seconds at the top peak, then lower slowly with total control."
    ],
    jointFriendlyMod:
      "Perform bodyweight-only without a mini-band while perfecting zero pelvic roll.",
    progression:
      "Use a medium-resistance fabric band with straight-leg abduction or add a side-plank clamshell.",
    loopSeconds: 4.5
  }),
  buildMovement({
    slug: "dead-bug",
    title: "Slow Controlled Dead Bug",
    category: "core",
    targetMuscles: "Transversus abdominis, deep core, pelvic floor",
    equipment: "Exercise mat",
    formCues: [
      "Lie supine with legs in 90/90 tabletop and arms vertical, gently pressing your low back flat into the mat.",
      "Exhale slowly as you extend opposite arm overhead and opposite leg straight out low over the mat.",
      "Stop lowering your leg the instant your low back wants to arch; return smoothly and switch sides."
    ],
    jointFriendlyMod:
      "Tap one bent-knee heel lightly to the floor at a time while keeping both arms steady.",
    progression:
      "Press a light stability ball firmly between the stationary hand and knee during each reach.",
    loopSeconds: 5.5
  }),
  buildMovement({
    slug: "side-plank-leg-lift",
    title: "Side Plank with Top Leg Lift",
    category: "core",
    targetMuscles: "Obliques, quadratus lumborum, gluteus medius",
    equipment: "Exercise mat",
    formCues: [
      "Stack elbow directly beneath your shoulder and press the forearm firmly into the mat.",
      "Lift hips into one crisp diagonal line from ear to ankle (or bottom knee) without sagging.",
      "Slowly raise and lower the top leg 8–10 inches while keeping your waist lifted and steady."
    ],
    jointFriendlyMod:
      "Bend the bottom knee 90 degrees resting on the mat (half side plank) to reduce shoulder and hip load.",
    progression:
      "Perform a full straight-leg side plank with slow 2-second top-leg abduction holds.",
    loopSeconds: 4.5
  }),
  buildMovement({
    slug: "bird-dog",
    title: "Quadruped Bird-Dog (3-Second Hold)",
    category: "core",
    targetMuscles: "Deep core anti-rotation, multifidus, glutes, scapular stabilizers",
    equipment: "Exercise mat",
    formCues: [
      "Set hands under shoulders and knees under hips; imagine balancing a warm teacup on your low back.",
      "Exhale and glide opposite arm forward (thumb up) and opposite heel straight back with zero hip twist.",
      "Hold 3 full seconds with level pelvis and long neck, then return quietly and alternate."
    ],
    jointFriendlyMod:
      "Slide hand and toe along the floor instead of lifting them high if balance or low back feels taxed.",
    progression:
      "Add a controlled under-torso elbow-to-knee tap or pair with a standing banded Pallof press.",
    loopSeconds: 6.0
  }),
  buildMovement({
    slug: "single-leg-head-turns",
    title: "Single-Leg Stance with Head Turns",
    category: "balance",
    targetMuscles: "Vestibular balance, ankle proprioceptors, foot tripod, glute medius",
    equipment: "Wall or chair nearby for safety",
    formCues: [
      "Root your foot tripod (big toe, little toe, heel) on a softly unlocked knee with level hips.",
      "Turn your head slowly left, center, and right while tracking your eyes smoothly across the room.",
      "Breathe evenly and use a light fingertip wall touch only if wobble breaks alignment."
    ],
    jointFriendlyMod:
      "Stand in a narrow tandem heel-to-toe stance (both feet on floor) near a wall.",
    progression:
      "Stand on a folded yoga mat or practice brief 5-second eyes-closed holds safely beside a wall.",
    loopSeconds: 5.0
  }),
  buildMovement({
    slug: "star-excursion-reach",
    title: "Single-Leg Star Excursion (Clock) Reaches",
    category: "balance",
    targetMuscles: "Ankle stability, knee tracking (VMO), glute medius, coordination",
    equipment: "Flat floor",
    formCues: [
      "Balance on one foot in a gentle mini-squat keeping your stance knee tracking strictly over your 2nd toe.",
      "Lightly tap your free toe to 12 o'clock (front), 3 o'clock (side), and 6 o'clock (back-diagonal).",
      "Keep 90% of your bodyweight anchored on the standing leg throughout all three clock points."
    ],
    jointFriendlyMod:
      "Shorten your reach distance closer to center and keep the stance knee bend shallow.",
    progression:
      "Reach slightly further out and hover the free toe 1 inch off the floor without touching down.",
    loopSeconds: 5.5
  }),
  buildMovement({
    slug: "cat-cow-thread-needle",
    title: "Cat-Cow & Thread-the-Needle Flow",
    category: "yoga",
    targetMuscles: "Thoracic spine mobility, shoulders, lumbar decompression",
    equipment: "Yoga mat",
    formCues: [
      "Inhale gently into Cow (chest lifts, tailbone softens) and exhale into rounded Cat (shoulder blades spread).",
      "From tabletop, open one arm skyward then thread it smoothly under your chest, resting shoulder gently toward the mat.",
      "Breathe deeply into your upper back and ribcage without forcing neck compression."
    ],
    jointFriendlyMod:
      "Place a folded blanket under knees and keep cervical/neck rotation gentle and pain-free.",
    progression:
      "Extend the top hand forward overhead during Thread-the-Needle to deepen thoracic opening.",
    loopSeconds: 6.0
  }),
  buildMovement({
    slug: "downward-dog-pedal",
    title: "Downward-Facing Dog with Slow Calf Pedal",
    category: "yoga",
    targetMuscles: "Calves, Achilles tendon, hamstrings, plantar fascia, shoulders",
    equipment: "Yoga mat",
    formCues: [
      "Spread fingers wide shoulder-width apart and press hips high and back into a long inverted-V.",
      "Keep a soft bend in both knees to prioritize a long, neutral spine over forcing heels flat.",
      "Slowly press one heel toward the mat while softening the opposite knee, alternating gently with your breath."
    ],
    jointFriendlyMod:
      "Elevate hands onto a sturdy chair or countertop to reduce wrist, shoulder, and hamstring strain.",
    progression:
      "Pause 3–5 full seconds on each single-heel press to lengthen Achilles and plantar fascia.",
    loopSeconds: 5.0
  }),
  buildMovement({
    slug: "low-lunge-hip-opener",
    title: "Low Crescent Lunge (Hip-Flexor Opener)",
    category: "yoga",
    targetMuscles: "Iliopsoas, rectus femoris (hip flexors), anterior hip capsule",
    equipment: "Yoga mat (folded pad under back knee)",
    formCues: [
      "Pad your back knee comfortably on a folded mat and stack your front knee directly over your front ankle.",
      "Gently tuck your tailbone underneath you first, then glide hips slightly forward until a mild front-hip stretch appears.",
      "Keep hands supported on your front thigh or float arms softly overhead with relaxed shoulders."
    ],
    jointFriendlyMod:
      "Rest hands on yoga blocks beside the front foot or on your front thigh to avoid low-back arching.",
    progression:
      "Add a gentle side-bend away from the kneeling hip to deepen psoas and lateral trunk release.",
    loopSeconds: 5.5
  }),
  buildMovement({
    slug: "reclined-figure-four",
    title: "Reclined Figure-4 Glute & Piriformis Release",
    category: "yoga",
    targetMuscles: "Piriformis, deep glutes, outer hip rotators (knee-safe)",
    equipment: "Yoga mat",
    formCues: [
      "Lie flat on your back with head, neck, and shoulders completely heavy and relaxed on the mat.",
      "Cross right ankle over left thigh and keep the crossed foot actively flexed (toes pulled back) to protect your knee.",
      "Gently draw the bottom thigh toward your chest until a soothing outer-glute stretch feels just right."
    ],
    jointFriendlyMod:
      "Keep the bottom foot planted on the floor (no pull-in) or loop a strap/towel behind the thigh.",
    progression:
      "Gently rock 1 inch side-to-side to massage the sacrum and explore lateral piriformis fibers.",
    loopSeconds: 5.5
  }),
  buildMovement({
    slug: "half-splits-hamstring",
    title: "Half-Splits Runner's Hamstring Glide",
    category: "yoga",
    targetMuscles: "Hamstrings, posterior knee and calf fascia",
    equipment: "Yoga mat + optional blocks or books",
    formCues: [
      "Shift hips backward over your back knee and straighten the front leg with a soft protective micro-bend.",
      "Pull front toes gently toward your shin and hinge forward with a flat, long spine—never slump.",
      "Glide smoothly in and out with your breath rather than yanking into a cold hamstring."
    ],
    jointFriendlyMod:
      "Place hands high on yoga blocks, thick books, or a chair seat with a generous knee micro-bend.",
    progression:
      "Slowly windshield-wiper the front foot left and right to mobilize medial and lateral hamstrings.",
    loopSeconds: 5.5
  }),
  buildMovement({
    slug: "legs-up-wall",
    title: "Legs-Up-The-Wall (Viparita Karani) Decompression",
    category: "yoga",
    targetMuscles: "Venous return, lower legs, lumbar spine, parasympathetic nervous system",
    equipment: "Yoga mat + wall (+ optional folded towel)",
    formCues: [
      "Scoot hips comfortably 4–8 inches from the wall and rest softly straight legs upward against the wall.",
      "Open arms wide palms-up, unclench your jaw, and let your shoulders melt into the mat.",
      "Breathe in a calm nasal rhythm: 4 seconds slow inhale, 6 seconds unhurried exhale."
    ],
    jointFriendlyMod:
      "Rest calves horizontally across a couch or chair seat (90/90) if hamstrings or low back feel tight.",
    progression:
      "Extend hold to 8–10 quiet minutes after Saturday's Long Run to boost venous return and calm heart rate.",
    loopSeconds: 6.0
  })
]);

export const MOVEMENTS_BY_SLUG = Object.freeze(
  Object.fromEntries(MOVEMENT_CATALOG.map((movement) => [movement.slug, movement]))
);

function buildActivity(spec) {
  if (!Object.hasOwn(MOVEMENTS_BY_SLUG, spec.slug)) {
    throw new Error(`Unknown movement slug in WEEKLY_PLAN: ${spec.slug}`);
  }
  const movement = MOVEMENTS_BY_SLUG[spec.slug];
  return {
    id: spec.id,
    order: spec.order,
    slug: spec.slug,
    title: spec.title,
    category: spec.category,
    setType: spec.setType,
    targetSets: spec.targetSets,
    warnAtSet: spec.warnAtSet,
    maxSafeSets: spec.maxSafeSets,
    repsOrDuration: spec.repsOrDuration,
    restSeconds: spec.restSeconds,
    postActivityRestSeconds: spec.postActivityRestSeconds,
    rpeTarget: spec.rpeTarget,
    estimatedSeconds: spec.estimatedSeconds,
    runnerRationale: spec.runnerRationale,
    safetyNotes: spec.safetyNotes,
    formCues: movement.formCues,
    jointFriendlyMod: movement.jointFriendlyMod,
    progression: movement.progression,
    videoUrl: movement.videoUrl,
    posterUrl: movement.posterUrl,
    optional: Boolean(spec.optional),
    targetMuscles: movement.targetMuscles,
    equipment: movement.equipment
  };
}

const WEEKDAY_SLOTS = Object.freeze([
  Object.freeze({ label: "Monday", shortLabel: "Mon" }),
  Object.freeze({ label: "Tuesday", shortLabel: "Tue" }),
  Object.freeze({ label: "Wednesday", shortLabel: "Wed" }),
  Object.freeze({ label: "Thursday", shortLabel: "Thu" }),
  Object.freeze({ label: "Friday", shortLabel: "Fri" }),
  Object.freeze({ label: "Saturday", shortLabel: "Sat" }),
  Object.freeze({ label: "Sunday", shortLabel: "Sun" })
]);

export const WEEKLY_PLAN = deepFreeze([
  {
    id: "mon",
    dayIndex: 0,
    originalDayIndex: 0,
    label: "Monday",
    shortLabel: "Mon",
    title: "Strength & Core A: Bone & Tendon Power",
    subtitle: "Axial bone-density loading, Achilles durability & anti-rotation core",
    whyTodayMatters:
      "Heavy-enough compound and unilateral lifts stimulate hip and spine bone mineral density while your legs are fresh after Sunday's restorative yoga.",
    primaryCategory: "strength",
    secondaryCategories: ["warmup", "balance", "core"],
    focusTags: ["Strength", "Core", "Balance"],
    estimatedMinutes: 42,
    intensityLabel: "Mod-Hard",
    rpeRange: "RPE 7–8",
    isRestDay: false,
    isRecoveryDay: false,
    restDayConfig: null,
    coachTip:
      "Prioritize 25–35 g of protein within 60 minutes of lifting to maximize muscle repair and bone-building signaling.",
    activities: [
      buildActivity({
        id: "mon-1",
        order: 1,
        slug: "dynamic-leg-swings",
        title: "Dynamic Leg Swings & Ankle Mobilization",
        category: "warmup",
        setType: "continuous",
        targetSets: 1,
        warnAtSet: 1,
        maxSafeSets: 2,
        repsOrDuration: "2:00 (60s/side)",
        restSeconds: 0,
        postActivityRestSeconds: 30,
        rpeTarget: "RPE 3",
        estimatedSeconds: 120,
        runnerRationale:
          "Lubricates hip capsules and mobilizes ankles prior to axial bone-density loading.",
        safetyNotes:
          "Use light wall fingertips and avoid forcing end-range swings with cold hamstrings.",
        optional: false
      }),
      buildActivity({
        id: "mon-2",
        order: 2,
        slug: "single-leg-head-turns",
        title: "Single-Leg Stance with Head Turns",
        category: "balance",
        setType: "sets",
        targetSets: 2,
        warnAtSet: 2,
        maxSafeSets: 3,
        repsOrDuration: "0:60 (30s/side)",
        restSeconds: 30,
        postActivityRestSeconds: 45,
        rpeTarget: "RPE 4",
        estimatedSeconds: 150,
        runnerRationale:
          "Primes ankle proprioceptors and vestibular balance while the nervous system is fresh before lifting.",
        safetyNotes:
          "Stand within fingertip reach of a wall or sturdy chair; switch to tandem stance if dizzy.",
        optional: false
      }),
      buildActivity({
        id: "mon-3",
        order: 3,
        slug: "goblet-squat",
        title: "Dumbbell Goblet Squat",
        category: "strength",
        setType: "sets",
        targetSets: 3,
        warnAtSet: 3,
        maxSafeSets: 4,
        repsOrDuration: "8–10 reps (3-1-1 tempo)",
        restSeconds: 90,
        postActivityRestSeconds: 90,
        rpeTarget: "RPE 7–8",
        estimatedSeconds: 360,
        runnerRationale:
          "Compound axial hip and spine loading preserves femoral neck and lumbar bone mineral density.",
        safetyNotes:
          "Stop at 3 quality sets—extra junk sets pile on quad fatigue that degrades Tuesday and Wednesday runs.",
        optional: false
      }),
      buildActivity({
        id: "mon-4",
        order: 4,
        slug: "single-leg-rdl",
        title: "Single-Leg Romanian Deadlift (SL-RDL)",
        category: "strength",
        setType: "sets",
        targetSets: 3,
        warnAtSet: 3,
        maxSafeSets: 4,
        repsOrDuration: "8 reps / side",
        restSeconds: 75,
        postActivityRestSeconds: 75,
        rpeTarget: "RPE 7–8",
        estimatedSeconds: 390,
        runnerRationale:
          "Builds single-leg hamstring strength, glute power, and pelvic balance required on every running stride.",
        safetyNotes:
          "Keep spine neutral and pelvis square; stop at 3 sets to keep hamstrings crisp for mid-week running.",
        optional: false
      }),
      buildActivity({
        id: "mon-5",
        order: 5,
        slug: "straight-leg-calf-raise",
        title: "Straight-Leg Single-Leg Calf Raise",
        category: "strength",
        setType: "sets",
        targetSets: 3,
        warnAtSet: 3,
        maxSafeSets: 4,
        repsOrDuration: "12 reps / side (3s lower)",
        restSeconds: 60,
        postActivityRestSeconds: 60,
        rpeTarget: "RPE 7",
        estimatedSeconds: 420,
        runnerRationale:
          "Slow-eccentric gastrocnemius loading increases Achilles tendon resilience for half-marathon and marathon mileage.",
        safetyNotes:
          "Exceeding 3 sets risks Achilles tendon irritation; keep heel lowering smooth over 3 full seconds.",
        optional: false
      }),
      buildActivity({
        id: "mon-6",
        order: 6,
        slug: "dead-bug",
        title: "Slow Controlled Dead Bug",
        category: "core",
        setType: "sets",
        targetSets: 3,
        warnAtSet: 3,
        maxSafeSets: 4,
        repsOrDuration: "10 reps (5/side slow)",
        restSeconds: 45,
        postActivityRestSeconds: 45,
        rpeTarget: "RPE 6.5",
        estimatedSeconds: 270,
        runnerRationale:
          "Strengthens deep transversus abdominis and anti-extension trunk control with zero loaded spinal flexion.",
        safetyNotes:
          "Exhale on every reach and stop lowering your leg before your lower back lifts off the mat.",
        optional: false
      }),
      buildActivity({
        id: "mon-7",
        order: 7,
        slug: "side-plank-leg-lift",
        title: "Side Plank with Top Leg Lift",
        category: "core",
        setType: "sets",
        targetSets: 2,
        warnAtSet: 2,
        maxSafeSets: 3,
        repsOrDuration: "0:60 (30s/side)",
        restSeconds: 45,
        postActivityRestSeconds: 0,
        rpeTarget: "RPE 7",
        estimatedSeconds: 165,
        runnerRationale:
          "Combines lateral oblique stability with glute medius activation to eliminate late-race hip drop.",
        safetyNotes:
          "Quality beats duration—bend the bottom knee to half side plank if hips begin to sag.",
        optional: false
      })
    ]
  },
  {
    id: "tue",
    dayIndex: 1,
    originalDayIndex: 1,
    label: "Tuesday",
    shortLabel: "Tue",
    title: "Easy Base Run + Balance & Coordination",
    subtitle: "Conversational Zone 2 aerobic miles framed by cadence & ankle balance",
    whyTodayMatters:
      "True easy running flushes Monday's strength stiffness, grows aerobic mitochondria without cortisol spikes, and sharpens late-mile balance.",
    primaryCategory: "running",
    secondaryCategories: ["warmup", "balance", "cooldown"],
    focusTags: ["Easy Run", "Balance", "Coordination"],
    estimatedMinutes: 48,
    intensityLabel: "Easy Zone 2",
    rpeRange: "RPE 3–4 (Zone 2)",
    isRestDay: false,
    isRecoveryDay: false,
    restDayConfig: null,
    coachTip:
      "Pass the Talk Test: if you cannot speak a complete sentence aloud, ease off the pace—Zone 2 builds marathon durability.",
    activities: [
      buildActivity({
        id: "tue-1",
        order: 1,
        slug: "dynamic-leg-swings",
        title: "Dynamic Leg Swings & Ankle Mobilization",
        category: "warmup",
        setType: "continuous",
        targetSets: 1,
        warnAtSet: 1,
        maxSafeSets: 2,
        repsOrDuration: "4:00 (swings + ankle rocks)",
        restSeconds: 0,
        postActivityRestSeconds: 30,
        rpeTarget: "RPE 3",
        estimatedSeconds: 240,
        runnerRationale:
          "Opens stride length and warms calves smoothly after Monday's lower-body strength work.",
        safetyNotes: "Keep movements rhythmic and relaxed; avoid ballistic kicking.",
        optional: false
      }),
      buildActivity({
        id: "tue-2",
        order: 2,
        slug: "a-march-skip",
        title: "A-March to Elastic A-Skip Coordination",
        category: "balance",
        setType: "sets",
        targetSets: 3,
        warnAtSet: 3,
        maxSafeSets: 4,
        repsOrDuration: "0:30 rhythmic drill",
        restSeconds: 45,
        postActivityRestSeconds: 60,
        rpeTarget: "RPE 4–5",
        estimatedSeconds: 180,
        runnerRationale:
          "Sharpens upright knee drive, midfoot landing, and opposite arm-leg coordination before running.",
        safetyNotes:
          "Cap at 3 crisp 30s sets—extra skipping sets over-fatigue calves before your base run.",
        optional: false
      }),
      buildActivity({
        id: "tue-3",
        order: 3,
        slug: "easy-base-run",
        title: "Easy Conversational Base Run (Zone 2)",
        category: "running",
        setType: "continuous",
        targetSets: 1,
        warnAtSet: 1,
        maxSafeSets: 1,
        repsOrDuration: "32:00 (Zone 2, RPE 3–4)",
        restSeconds: 0,
        postActivityRestSeconds: 120,
        rpeTarget: "RPE 3–4",
        estimatedSeconds: 1920,
        runnerRationale:
          "Builds aerobic capillary density and flushes Monday soreness without triggering excessive cortisol.",
        safetyNotes:
          "Speak in full sentences (Zone 2); adding a second full run today disrupts polarized recovery.",
        optional: false
      }),
      buildActivity({
        id: "tue-4",
        order: 4,
        slug: "star-excursion-reach",
        title: "Single-Leg Star Excursion (Clock) Reaches",
        category: "balance",
        setType: "sets",
        targetSets: 2,
        warnAtSet: 2,
        maxSafeSets: 3,
        repsOrDuration: "6 clock cycles / side",
        restSeconds: 45,
        postActivityRestSeconds: 30,
        rpeTarget: "RPE 5",
        estimatedSeconds: 225,
        runnerRationale:
          "Trains knee tracking and ankle stability under mild post-run fatigue, mirroring late-race gait demands.",
        safetyNotes:
          "Do not let the standing knee collapse inward; shorten reach distance if fatigued.",
        optional: false
      }),
      buildActivity({
        id: "tue-5",
        order: 5,
        slug: "standing-calf-cooldown",
        title: "Post-Run Standing Calf & Hip Decompression",
        category: "cooldown",
        setType: "continuous",
        targetSets: 1,
        warnAtSet: 1,
        maxSafeSets: 2,
        repsOrDuration: "4:00 (2:00/side)",
        restSeconds: 0,
        postActivityRestSeconds: 0,
        rpeTarget: "RPE 2",
        estimatedSeconds: 240,
        runnerRationale:
          "Restores ankle dorsiflexion and releases tight hip flexors immediately after running.",
        safetyNotes: "Stretch to mild tension only—never bounce on a warm Achilles tendon.",
        optional: false
      })
    ]
  },
  {
    id: "wed",
    dayIndex: 2,
    originalDayIndex: 2,
    label: "Wednesday",
    shortLabel: "Wed",
    title: "Quality Run: Controlled Tempo & Strides",
    subtitle: "Half-marathon threshold cruise intervals + crisp neuromuscular strides",
    whyTodayMatters:
      "Controlled 6-minute tempo cruises raise lactate threshold safely, while 20-second strides with full walk rests sharpen stride economy.",
    primaryCategory: "running",
    secondaryCategories: ["warmup", "cooldown"],
    focusTags: ["Tempo", "Strides", "Running Economy"],
    estimatedMinutes: 52,
    intensityLabel: "Quality Tempo",
    rpeRange: "RPE 6.5–7 (Zone 3–4)",
    isRestDay: false,
    isRecoveryDay: false,
    restDayConfig: null,
    coachTip:
      "Honor the full 120s and 60s scheduled walk rests—keeping quality reps crisp prevents excess tendon fatigue.",
    activities: [
      buildActivity({
        id: "wed-1",
        order: 1,
        slug: "dynamic-leg-swings",
        title: "Dynamic Leg Swings & Ankle Mobilization",
        category: "warmup",
        setType: "continuous",
        targetSets: 1,
        warnAtSet: 1,
        maxSafeSets: 2,
        repsOrDuration: "4:00 (swings + ankle rocks)",
        restSeconds: 0,
        postActivityRestSeconds: 30,
        rpeTarget: "RPE 3",
        estimatedSeconds: 240,
        runnerRationale:
          "Essential dynamic hip and ankle preparation before faster mid-week turnover.",
        safetyNotes: "Never skip warm-up mobility prior to threshold running.",
        optional: false
      }),
      buildActivity({
        id: "wed-2",
        order: 2,
        slug: "easy-base-run",
        title: "Easy Warm-Up Jog",
        category: "warmup",
        setType: "continuous",
        targetSets: 1,
        warnAtSet: 1,
        maxSafeSets: 1,
        repsOrDuration: "10:00 (Zone 2 easy)",
        restSeconds: 0,
        postActivityRestSeconds: 60,
        rpeTarget: "RPE 3",
        estimatedSeconds: 600,
        runnerRationale:
          "Gradually elevates core temperature, synovial fluid, and tendon elasticity prior to tempo work.",
        safetyNotes: "Keep pace strictly easy Zone 2 so legs arrive fresh for the tempo blocks.",
        optional: false
      }),
      buildActivity({
        id: "wed-3",
        order: 3,
        slug: "tempo-stride-run",
        title: "Controlled Tempo Cruise Intervals",
        category: "running",
        setType: "sets",
        targetSets: 3,
        warnAtSet: 3,
        maxSafeSets: 4,
        repsOrDuration: "6:00 @ Half-Marathon RPE 6.5–7",
        restSeconds: 120,
        postActivityRestSeconds: 120,
        rpeTarget: "RPE 6.5–7",
        estimatedSeconds: 1320,
        runnerRationale:
          "Builds half-marathon and marathon lactate threshold cleanly with scheduled 2-minute walk/jog recoveries.",
        safetyNotes:
          "Exceeding 3 tempo cruise blocks elevates cortisol and tendon strain without extra threshold benefit.",
        optional: false
      }),
      buildActivity({
        id: "wed-4",
        order: 4,
        slug: "tempo-stride-run",
        title: "Relaxed Form Strides",
        category: "running",
        setType: "sets",
        targetSets: 4,
        warnAtSet: 4,
        maxSafeSets: 5,
        repsOrDuration: "0:20 smooth brisk stride",
        restSeconds: 60,
        postActivityRestSeconds: 60,
        rpeTarget: "RPE 7–7.5",
        estimatedSeconds: 260,
        runnerRationale:
          "Reinforces fast, relaxed neuromuscular running economy without deep anaerobic fatigue.",
        safetyNotes:
          "Take the full 60-second walk recovery between strides; never sprint to maximal strain.",
        optional: false
      }),
      buildActivity({
        id: "wed-5",
        order: 5,
        slug: "easy-base-run",
        title: "Easy Cool-Down Jog / Brisk Walk",
        category: "cooldown",
        setType: "continuous",
        targetSets: 1,
        warnAtSet: 1,
        maxSafeSets: 1,
        repsOrDuration: "6:00 very easy",
        restSeconds: 0,
        postActivityRestSeconds: 30,
        rpeTarget: "RPE 2–3",
        estimatedSeconds: 360,
        runnerRationale:
          "Lowers heart rate smoothly and clears residual metabolic byproducts after faster running.",
        safetyNotes:
          "Drop to a brisk walk whenever needed so breathing returns to calm nasal rhythm.",
        optional: false
      }),
      buildActivity({
        id: "wed-6",
        order: 6,
        slug: "standing-calf-cooldown",
        title: "Post-Run Standing Calf & Hip Decompression",
        category: "cooldown",
        setType: "continuous",
        targetSets: 1,
        warnAtSet: 1,
        maxSafeSets: 2,
        repsOrDuration: "4:00 (2:00/side)",
        restSeconds: 0,
        postActivityRestSeconds: 0,
        rpeTarget: "RPE 2",
        estimatedSeconds: 240,
        runnerRationale:
          "Prevents post-tempo calf and Achilles stiffening before Thursday's strength work.",
        safetyNotes: "Hold both straight-knee and bent-knee variations gently without forcing range.",
        optional: false
      })
    ]
  },
  {
    id: "thu",
    dayIndex: 3,
    originalDayIndex: 3,
    label: "Thursday",
    shortLabel: "Thu",
    title: "Strength & Balance B: Hip, Soleus & Core",
    subtitle: "72h post-Mon unilateral strength, deep soleus load & spine-safe core",
    whyTodayMatters:
      "Spaced 72 hours after Monday and 48 hours before Saturday's Long Run, today strengthens the soleus and glute medius that protect marathon form.",
    primaryCategory: "strength",
    secondaryCategories: ["warmup", "balance", "core"],
    focusTags: ["Strength", "Soleus", "Balance", "Core"],
    estimatedMinutes: 42,
    intensityLabel: "Moderate",
    rpeRange: "RPE 6.5–7.5",
    isRestDay: false,
    isRecoveryDay: false,
    restDayConfig: null,
    coachTip:
      "Stop at the prescribed 2–3 quality sets so Friday's rest day leaves your legs genuinely bouncy for Saturday's Long Run.",
    activities: [
      buildActivity({
        id: "thu-1",
        order: 1,
        slug: "cat-cow-thread-needle",
        title: "Cat-Cow & Thread-the-Needle Spine Opener",
        category: "warmup",
        setType: "continuous",
        targetSets: 1,
        warnAtSet: 1,
        maxSafeSets: 2,
        repsOrDuration: "3:00 gentle flow",
        restSeconds: 0,
        postActivityRestSeconds: 20,
        rpeTarget: "RPE 2–3",
        estimatedSeconds: 180,
        runnerRationale:
          "Releases thoracic and ribcage stiffness accumulated during Wednesday's tempo run.",
        safetyNotes: "Pad knees on a folded mat and keep neck movement smooth and comfortable.",
        optional: false
      }),
      buildActivity({
        id: "thu-2",
        order: 2,
        slug: "star-excursion-reach",
        title: "Single-Leg Star Excursion (Clock) Reaches",
        category: "balance",
        setType: "sets",
        targetSets: 2,
        warnAtSet: 2,
        maxSafeSets: 3,
        repsOrDuration: "6 clock cycles / side",
        restSeconds: 40,
        postActivityRestSeconds: 45,
        rpeTarget: "RPE 4–5",
        estimatedSeconds: 220,
        runnerRationale:
          "Activates dynamic hip-knee-ankle alignment and foot tripod proprioception before unilateral strength.",
        safetyNotes:
          "Keep 90% of weight on the standing leg and stop before stance knee drifts inward.",
        optional: false
      }),
      buildActivity({
        id: "thu-3",
        order: 3,
        slug: "reverse-lunge-knee-drive",
        title: "Reverse Lunge to Runner's Knee Drive",
        category: "strength",
        setType: "sets",
        targetSets: 3,
        warnAtSet: 3,
        maxSafeSets: 4,
        repsOrDuration: "8 reps / side",
        restSeconds: 75,
        postActivityRestSeconds: 75,
        rpeTarget: "RPE 7",
        estimatedSeconds: 390,
        runnerRationale:
          "Joint-friendly unilateral leg power and hip-flexor drive that directly transfers to marathon hill running.",
        safetyNotes:
          "Cap at 3 sets so Friday's rest leaves legs completely fresh for Saturday's Long Run.",
        optional: false
      }),
      buildActivity({
        id: "thu-4",
        order: 4,
        slug: "glute-bridge-hip-thrust",
        title: "Loaded Glute Bridge / Hip Thrust",
        category: "strength",
        setType: "sets",
        targetSets: 3,
        warnAtSet: 3,
        maxSafeSets: 4,
        repsOrDuration: "10 reps (2s peak squeeze)",
        restSeconds: 75,
        postActivityRestSeconds: 60,
        rpeTarget: "RPE 7",
        estimatedSeconds: 330,
        runnerRationale:
          "Builds posterior hip extension power for strong late-mile marathon posture and bone loading.",
        safetyNotes:
          "Keep ribs knitted down at the top—power from glutes, never by overarching the low back.",
        optional: false
      }),
      buildActivity({
        id: "thu-5",
        order: 5,
        slug: "bent-knee-soleus-raise",
        title: "Bent-Knee Soleus Calf Raise",
        category: "strength",
        setType: "sets",
        targetSets: 3,
        warnAtSet: 3,
        maxSafeSets: 4,
        repsOrDuration: "12 reps (3s slow lower)",
        restSeconds: 60,
        postActivityRestSeconds: 60,
        rpeTarget: "RPE 7",
        estimatedSeconds: 345,
        runnerRationale:
          "Targets the deep soleus muscle, which absorbs 6–8× bodyweight during distance running.",
        safetyNotes:
          "Keep knees bent ~25–30° throughout; >3 sets risks calf cramping ahead of Saturday's Long Run.",
        optional: false
      }),
      buildActivity({
        id: "thu-6",
        order: 6,
        slug: "banded-hip-abduction",
        title: "Banded Side-Lying Hip Abduction / Clamshell",
        category: "strength",
        setType: "sets",
        targetSets: 2,
        warnAtSet: 2,
        maxSafeSets: 3,
        repsOrDuration: "12 reps / side (2s hold)",
        restSeconds: 45,
        postActivityRestSeconds: 45,
        rpeTarget: "RPE 6.5",
        estimatedSeconds: 225,
        runnerRationale:
          "Strengthens glute medius endurance to prevent pelvic drop, runner's knee, and IT-band irritation.",
        safetyNotes:
          "Keep hips stacked strictly vertical—do not roll backward to cheat extra height.",
        optional: false
      }),
      buildActivity({
        id: "thu-7",
        order: 7,
        slug: "bird-dog",
        title: "Quadruped Bird-Dog (3-Second Hold)",
        category: "core",
        setType: "sets",
        targetSets: 3,
        warnAtSet: 3,
        maxSafeSets: 4,
        repsOrDuration: "8 reps / side (3s hold)",
        restSeconds: 45,
        postActivityRestSeconds: 0,
        rpeTarget: "RPE 6",
        estimatedSeconds: 360,
        runnerRationale:
          "Develops spine-neutral anti-rotation core stability and deep multifidus support for long runs.",
        safetyNotes:
          "Avoid lifting the rear leg too high; keep pelvis flat like balancing a teacup on your low back.",
        optional: false
      })
    ]
  },
  {
    id: "fri",
    dayIndex: 4,
    originalDayIndex: 4,
    label: "Friday",
    shortLabel: "Fri",
    title: "Full Rest & Tendon Remodeling Day",
    subtitle: "Pre-Long-Run taper for collagen repair, glycogen loading & deep sleep",
    whyTodayMatters:
      "Tendon collagen synthesis and bone adaptation peak during rest—honoring Friday is what turns hard work into marathon fitness.",
    primaryCategory: "rest",
    secondaryCategories: ["yoga"],
    focusTags: ["Rest Day", "Recovery", "Taper"],
    estimatedMinutes: 5,
    intensityLabel: "Full Rest",
    rpeRange: "RPE 1 (Rest)",
    isRestDay: true,
    isRecoveryDay: false,
    restDayConfig: {
      recoveryHeadline: "Rest Is Where Tendons & Bones Grow Stronger",
      rationale:
        "Tendon collagen remodeling, glycogen replenishment, and bone mineral adaptation peak 24–48 hours after loading. Protecting Friday's full rest day ensures fresh, resilient legs entering Saturday's Half-Marathon/Marathon Long Run.",
      checklistItems: [
        {
          id: "hydration-electrolytes",
          label: "Hydration & Electrolytes",
          detail:
            "2.2–2.5 L water + 1 electrolyte serving to top up plasma volume before Saturday's Long Run."
        },
        {
          id: "protein-carb-fuel",
          label: "Protein & Pre-Long-Run Carbs",
          detail:
            "25–35 g protein per meal for muscle repair + complex carbs at dinner for glycogen storage."
        },
        {
          id: "sleep-recovery",
          label: "7.5–8.5 Hours Restorative Sleep",
          detail:
            "Deep sleep drives growth hormone release, Achilles collagen remodeling, and bone recovery."
        },
        {
          id: "gentle-walk-optional",
          label: "Optional 15-Min Casual Walk",
          detail:
            "Easy non-impact circulation only if desired—keep effort minimal with zero structured workout."
        },
        {
          id: "long-run-gear-prep",
          label: "Saturday Long Run Gear Prep",
          detail:
            "Lay out running shoes, hydration flask, electrolytes, and gels/chews tonight for a smooth morning."
        }
      ]
    },
    coachTip:
      "Rest is active training: hydrate with electrolytes, enjoy complex carbs at dinner, and aim for 7.5–8.5 hours of sleep tonight.",
    activities: [
      buildActivity({
        id: "fri-1",
        order: 1,
        slug: "legs-up-wall",
        title: "Optional: Legs-Up-The-Wall Decompression",
        category: "rest",
        setType: "continuous",
        targetSets: 1,
        warnAtSet: 1,
        maxSafeSets: 2,
        repsOrDuration: "5:00 gentle breathing",
        restSeconds: 0,
        postActivityRestSeconds: 0,
        rpeTarget: "RPE 1",
        estimatedSeconds: 300,
        runnerRationale:
          "Completely optional parasympathetic and venous-return reset celebrating full rest as tendon remodeling.",
        safetyNotes:
          "Skipping this never counts against you—bend knees over a couch/chair if hamstrings feel tight.",
        optional: true
      })
    ]
  },
  {
    id: "sat",
    dayIndex: 5,
    originalDayIndex: 5,
    label: "Saturday",
    shortLabel: "Sat",
    title: "Weekend Long Run (Half / Marathon Base)",
    subtitle: "Steady Zone 2 endurance blocks with scheduled 60s hydration & fuel breaks",
    whyTodayMatters:
      "Four structured 18-minute blocks with built-in 60-second walk-and-sip rests train marathon fueling habits while trimming bone-stress load.",
    primaryCategory: "running",
    secondaryCategories: ["warmup", "balance", "cooldown"],
    focusTags: ["Long Run", "Endurance", "Fueling"],
    estimatedMinutes: 88,
    intensityLabel: "Long Endurance",
    rpeRange: "RPE 4–5 (Zone 2)",
    isRestDay: false,
    isRecoveryDay: false,
    restDayConfig: null,
    coachTip:
      "Start fueling with electrolytes and carbs by minute 30–35 rather than waiting until you feel tired.",
    activities: [
      buildActivity({
        id: "sat-1",
        order: 1,
        slug: "dynamic-leg-swings",
        title: "Dynamic Leg Swings & Ankle Mobilization",
        category: "warmup",
        setType: "continuous",
        targetSets: 1,
        warnAtSet: 1,
        maxSafeSets: 2,
        repsOrDuration: "5:00 (swings + ankle rocks)",
        restSeconds: 0,
        postActivityRestSeconds: 30,
        rpeTarget: "RPE 3",
        estimatedSeconds: 300,
        runnerRationale:
          "Thorough hip and ankle joint lubrication before the highest-impact session of the week.",
        safetyNotes: "Stay tall and controlled—save energy for the long endurance blocks ahead.",
        optional: false
      }),
      buildActivity({
        id: "sat-2",
        order: 2,
        slug: "a-march-skip",
        title: "A-March to Elastic A-Skip Activation",
        category: "balance",
        setType: "sets",
        targetSets: 2,
        warnAtSet: 2,
        maxSafeSets: 3,
        repsOrDuration: "0:20 crisp drills",
        restSeconds: 30,
        postActivityRestSeconds: 60,
        rpeTarget: "RPE 4",
        estimatedSeconds: 70,
        runnerRationale:
          "Brief glute and cadence wake-up to promote light midfoot landing from kilometer one.",
        safetyNotes: "Stop at 2 brief 20s sets so legs stay completely fresh entering the Long Run.",
        optional: false
      }),
      buildActivity({
        id: "sat-3",
        order: 3,
        slug: "long-run-endurance",
        title: "Long-Distance Aerobic Endurance Blocks",
        category: "running",
        setType: "sets",
        targetSets: 4,
        warnAtSet: 4,
        maxSafeSets: 5,
        repsOrDuration: "18:00 steady Zone 2 (72m total; scale 15–22m)",
        restSeconds: 60,
        postActivityRestSeconds: 120,
        rpeTarget: "RPE 4–5",
        estimatedSeconds: 4500,
        runnerRationale:
          "Scheduled 60-second walk-and-sip rests normalize marathon fueling habits and cut cumulative bone-stress load.",
        safetyNotes:
          "Respect the Set 4 ceiling—unplanned extra blocks create abrupt mileage spikes that heighten stress-fracture risk.",
        optional: false
      }),
      buildActivity({
        id: "sat-4",
        order: 4,
        slug: "standing-calf-cooldown",
        title: "Post-Run Standing Calf & Hip Decompression",
        category: "cooldown",
        setType: "continuous",
        targetSets: 1,
        warnAtSet: 1,
        maxSafeSets: 2,
        repsOrDuration: "6:00 (walk-down + stretch)",
        restSeconds: 0,
        postActivityRestSeconds: 0,
        rpeTarget: "RPE 2",
        estimatedSeconds: 360,
        runnerRationale:
          "Gradual cardiovascular cool-down plus immediate Achilles, soleus, and hip-flexor decompression.",
        safetyNotes:
          "Walk 2–3 minutes first before gentle stretching; refuel with protein and electrolytes within 60 minutes.",
        optional: false
      })
    ]
  },
  {
    id: "sun",
    dayIndex: 6,
    originalDayIndex: 6,
    label: "Sunday",
    shortLabel: "Sun",
    title: "Runner's Restorative Yoga & Mobility",
    subtitle: "Knee-safe post-Long-Run hip, hamstring, calf & nervous-system decompression",
    whyTodayMatters:
      "Zero-impact restorative mobility gives your body 48 hours of impact-free recovery after Saturday's Long Run while restoring ankle and hip range.",
    primaryCategory: "yoga",
    secondaryCategories: ["rest"],
    focusTags: ["Yoga", "Mobility", "Active Recovery"],
    estimatedMinutes: 30,
    intensityLabel: "Restorative",
    rpeRange: "RPE 2 (Restorative)",
    isRestDay: false,
    isRecoveryDay: true,
    restDayConfig: null,
    coachTip:
      "Move at a calm 2/10 effort—never force deep end-range stretches on tired post-Long-Run hamstrings.",
    activities: [
      buildActivity({
        id: "sun-1",
        order: 1,
        slug: "cat-cow-thread-needle",
        title: "Cat-Cow & Thread-the-Needle Thoracic Flow",
        category: "yoga",
        setType: "sets",
        targetSets: 2,
        warnAtSet: 2,
        maxSafeSets: 3,
        repsOrDuration: "1:00 (flow + 30s/side)",
        restSeconds: 20,
        postActivityRestSeconds: 20,
        rpeTarget: "RPE 2",
        estimatedSeconds: 140,
        runnerRationale:
          "Decompresses upper back, shoulders, and ribcage after Saturday's long-run arm carriage.",
        safetyNotes:
          "Move slowly with your breath; place a folded towel under knees if sensitive.",
        optional: false
      }),
      buildActivity({
        id: "sun-2",
        order: 2,
        slug: "downward-dog-pedal",
        title: "Downward-Facing Dog with Slow Calf Pedal",
        category: "yoga",
        setType: "sets",
        targetSets: 2,
        warnAtSet: 2,
        maxSafeSets: 3,
        repsOrDuration: "1:00 slow alternating heels",
        restSeconds: 30,
        postActivityRestSeconds: 20,
        rpeTarget: "RPE 2–3",
        estimatedSeconds: 150,
        runnerRationale:
          "Gently lengthens calves, Achilles tendons, and plantar fascia while resting in child's pose between rounds.",
        safetyNotes:
          "Keep knees softly bent or elevate hands onto a sturdy chair if wrists or hamstrings feel tight.",
        optional: false
      }),
      buildActivity({
        id: "sun-3",
        order: 3,
        slug: "low-lunge-hip-opener",
        title: "Low Crescent Lunge Hip-Flexor Opener",
        category: "yoga",
        setType: "sets",
        targetSets: 2,
        warnAtSet: 2,
        maxSafeSets: 3,
        repsOrDuration: "1:30 (45s/side, padded knee)",
        restSeconds: 20,
        postActivityRestSeconds: 20,
        rpeTarget: "RPE 2",
        estimatedSeconds: 200,
        runnerRationale:
          "Releases tight iliopsoas and hip flexors shortened by repetitive long-distance running stride flexion.",
        safetyNotes:
          "Always cushion the back knee and tuck your tailbone before gliding forward to protect the low back.",
        optional: false
      }),
      buildActivity({
        id: "sun-4",
        order: 4,
        slug: "half-splits-hamstring",
        title: "Half-Splits Runner's Hamstring Glide",
        category: "yoga",
        setType: "sets",
        targetSets: 2,
        warnAtSet: 2,
        maxSafeSets: 3,
        repsOrDuration: "1:30 (45s/side, micro-bend)",
        restSeconds: 20,
        postActivityRestSeconds: 20,
        rpeTarget: "RPE 2",
        estimatedSeconds: 200,
        runnerRationale:
          "Restores smooth hamstring glide without aggravating proximal hamstring tendons or sciatic tension.",
        safetyNotes:
          "Keep a soft knee micro-bend and a flat spine; elevate hands onto blocks or books as needed.",
        optional: false
      }),
      buildActivity({
        id: "sun-5",
        order: 5,
        slug: "reclined-figure-four",
        title: "Reclined Figure-4 Glute & Piriformis Release",
        category: "yoga",
        setType: "sets",
        targetSets: 2,
        warnAtSet: 2,
        maxSafeSets: 3,
        repsOrDuration: "2:00 (60s/side)",
        restSeconds: 20,
        postActivityRestSeconds: 20,
        rpeTarget: "RPE 2",
        estimatedSeconds: 260,
        runnerRationale:
          "Knee-safe alternative to deep floor pigeon that relieves outer glute and piriformis tightness.",
        safetyNotes:
          "Keep the crossed foot actively flexed to stabilize the knee joint; never tug forcefully.",
        optional: false
      }),
      buildActivity({
        id: "sun-6",
        order: 6,
        slug: "legs-up-wall",
        title: "Legs-Up-The-Wall (Viparita Karani) Finale",
        category: "yoga",
        setType: "continuous",
        targetSets: 1,
        warnAtSet: 1,
        maxSafeSets: 2,
        repsOrDuration: "5:00 slow nasal breathing",
        restSeconds: 0,
        postActivityRestSeconds: 0,
        rpeTarget: "RPE 1",
        estimatedSeconds: 300,
        runnerRationale:
          "Promotes venous return from tired legs and shifts the nervous system into parasympathetic recovery.",
        safetyNotes:
          "Rest calves horizontally over a chair or couch seat if straight legs against the wall pull on hamstrings.",
        optional: false
      })
    ]
  }
]);

export function applyDayOrder(days = WEEKLY_PLAN, dayOrder = null) {
  if (!Array.isArray(days)) {
    return [];
  }
  const byId = new Map();
  for (const day of days) {
    if (day && typeof day.id === "string") {
      byId.set(day.id, day);
    }
  }

  const ordered = [];
  const seen = new Set();

  if (Array.isArray(dayOrder)) {
    for (const id of dayOrder) {
      if (typeof id === "string" && byId.has(id) && !seen.has(id)) {
        ordered.push(byId.get(id));
        seen.add(id);
      }
    }
  }

  for (const day of days) {
    if (day && typeof day.id === "string" && !seen.has(day.id)) {
      ordered.push(day);
      seen.add(day.id);
    }
  }

  return ordered.map((day, idx) => {
    const slot = WEEKDAY_SLOTS[idx];
    return {
      ...day,
      dayIndex: idx,
      label: slot ? slot.label : day.label,
      shortLabel: slot ? slot.shortLabel : day.shortLabel
    };
  });
}

export function getPlan(dayOrder = null) {
  return {
    profile: ATHLETE_PROFILE,
    days: applyDayOrder(WEEKLY_PLAN, dayOrder),
    exerciseLibrary: MOVEMENT_CATALOG
  };
}

export function getDayById(dayId, days = WEEKLY_PLAN) {
  if (typeof dayId !== "string" || !Array.isArray(days)) {
    return null;
  }
  return days.find((day) => day && day.id === dayId) ?? null;
}

export function getActivityById(dayId, activityId, days = WEEKLY_PLAN) {
  const day = getDayById(dayId, days);
  if (!day || typeof activityId !== "string" || !Array.isArray(day.activities)) {
    return null;
  }
  return day.activities.find((activity) => activity && activity.id === activityId) ?? null;
}

export function getMovementBySlug(slug) {
  if (typeof slug !== "string" || !Object.hasOwn(MOVEMENTS_BY_SLUG, slug)) {
    return null;
  }
  return MOVEMENTS_BY_SLUG[slug];
}
