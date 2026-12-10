// Optional home strength + power program: Tuesdays (A, upper + power) and Thursdays (B, lower + power), one MONTH at a time with a
// different workout each week (Foundation -> Variation -> Build -> Build 2 -> Deload).
// ONE definition, two prescriptions: each move carries a primary dose (`main`) and a lighter, low-impact dose (`light`) so the same
// session can scale up or down.
// Enable it in RunCoach with RC_HOME_FROM=YYYY-MM-DD, or in Strength Coach with SC_HOME_FROM=YYYY-MM-DD; that date (rolled back to its
// Monday) is week 1. Edit WEEKS below to write your own program.
//
// Why the sessions look like this:
//   - They are the HEAVY, LOW-REP days of the week: power first (fresh), then heavy compound strength (4-6 reps for the primary dose,
//     6-8 for the lighter one), 2-3 reps in reserve, and no conditioning finisher (classes and runs already cover that).
//   - Power work: the primary dose gets low-volume jumps/swings (cheap, good for running economy); the lighter dose is low-impact
//     (fast-up squats, light swings, push press, bike sprints).
//   - Tuesday (A) keeps its legs moderate (a quality run may follow the next day); Thursday (B) carries the heavy leg strength
//     (about 48 h before a weekend long run).
//   - Paired moves (A1/A2) can be alternated to save time.
//   - img/lightImg: ids for an optional 2-frame form loop. No images are shipped: put your own in data/ex/<id>/0.jpg and
//     1.jpg (the app shows a figure only when both exist).
const EQUIPMENT = 'dumbbells, barbell + squat rack, bench, resistance bands, stationary bike';

// ---- move library ----
const M = {
  bikeWalk: { name: 'Easy bike or treadmill walk', img: 'Bicycling_Stationary', warm: true, cue: 'Easy enough to chat.' },
  pullApart: { name: 'Band pull-apart', img: 'Band_Pull_Apart', warm: true, cue: 'Arms long, squeeze the shoulder blades together.' },
  wgs: { name: 'World’s greatest stretch', img: 'Worlds_Greatest_Stretch', warm: true, cue: 'Long spine, rotate from the mid-back.' },
  catCow: { name: 'Cat-cow', img: 'Cat_Stretch', warm: true, cue: 'Match the movement to your breath.' },
  monster: { name: 'Banded lateral walk', img: 'Monster_Walk', warm: true, cue: 'Band above the knees, stay low and level.' },
  bwSquat: { name: 'Bodyweight squat', img: 'Bodyweight_Squat', warm: true, cue: 'Slow down, smooth up.' },
  glBridge: { name: 'Glute bridge', img: 'Butt_Lift_Bridge', warm: true, cue: 'Exhale as you lift, ribs down, pause at the top.' },
  stretchA: { name: 'Hip flexor + chest doorway stretch', img: 'Kneeling_Hip_Flexor', warm: true, cue: 'Slow breaths, no bouncing.' },
  stretchB: { name: 'Figure-4 + hamstring strap stretch', img: 'Hamstring_Stretch', warm: true, cue: 'Slow breaths, sit into it gently.' },
  // power
  squatJump: { name: 'Squat jump', lightName: 'Fast-up goblet squat', img: 'Freehand_Jump_Squat', lightImg: 'Goblet_Squat', power: true, cue: 'Power work: every rep as fast as you can make it. Stop the set if a rep slows down.' },
  broadJump: { name: 'Broad jump', lightName: 'Bike power sprint', img: 'Freehand_Jump_Squat', lightImg: 'Bicycling_Stationary', power: true, cue: 'Maximum intent, short efforts, full recovery. Stick each landing (bike: seated, high resistance).' },
  latBound: { name: 'Lateral bound', lightName: 'Bike power sprint', img: 'Lateral_Bound', lightImg: 'Bicycling_Stationary', power: true, cue: 'Push sideways off one leg, land soft on the other and hold for a beat (bike: seated, high resistance).' },
  dbSwing: { name: 'DB swing', lightName: 'DB swing (light)', img: 'One-Arm_Kettlebell_Swings', power: true, cue: 'Hinge, not squat: hips back, then snap them through so the DB floats to chest height. Arms just guide it.' },
  // upper push
  dbBench: { name: 'DB bench press', img: 'Dumbbell_Bench_Press', cue: 'Feet planted, shoulder blades pinned back, elbows about 45°; lower under control, press up fast.' },
  bbBench: { name: 'Barbell bench press (rack safeties set)', lightName: 'DB bench press', img: 'Barbell_Bench_Press_-_Medium_Grip', lightImg: 'Dumbbell_Bench_Press', cue: 'Set the safeties first. Bar to the lower chest, press up and slightly back, fast.' },
  pushPress: { name: 'DB push press', lightName: 'DB push press (light)', img: 'Push_Press', cue: 'Short dip at the knees, drive up and let the legs launch the press. Ribs stay down at the top.' },
  dbOhp: { name: 'Standing DB shoulder press', lightName: 'Half-kneeling one-arm DB press', img: 'Dumbbell_Shoulder_Press', lightImg: 'Dumbbell_One-Arm_Shoulder_Press', cue: 'Squeeze the glutes, ribs down, press straight up.' },
  pushup: { name: 'Push-up', lightName: 'Incline push-up (hands on the bench)', img: 'Pushups', lightImg: 'Incline_Push-Up', cue: 'Body in one line, exhale as you push away fast.' },
  // upper pull
  dbRow: { name: 'One-arm DB row (hand and knee on the bench)', img: 'One-Arm_Dumbbell_Row', cue: 'Flat back, pull the elbow to the hip fast, lower for 2 seconds, no twisting.' },
  invRow: { name: 'Inverted row (bar in the rack)', lightName: 'Inverted row (bar set high in the rack)', img: 'Inverted_Row', cue: 'Body straight, pull the chest to the bar, lower slowly. Higher bar = easier.' },
  bbRow: { name: 'Barbell bent-over row', lightName: 'DB bent-over row', img: 'Bent_Over_Barbell_Row', lightImg: 'Bent_Over_Two-Dumbbell_Row', cue: 'Flat back, pull to the lower ribs fast, lower slow.' },
  latPull: { name: 'Band lat pulldown (band high on the rack)', img: 'Full_Range-Of-Motion_Lat_Pulldown', cue: 'Kneel tall, pull the elbows down to the ribs.' },
  pullover: { name: 'DB pullover (across the bench)', img: 'Bent-Arm_Dumbbell_Pullover', cue: 'Ribs down, lower behind the head only as far as the ribs stay down, pull back over the chest.' },
  facePull: { name: 'Band face pull (band on the rack)', img: 'Face_Pull', cue: 'Pull to the forehead, elbows high, thumbs back.' },
  revFly: { name: 'Band reverse fly', img: 'Back_Flyes_-_With_Bands', cue: 'Arms long, open wide, squeeze between the shoulder blades.' },
  // lower
  backSquat: { name: 'Barbell back squat (rack)', lightName: 'Goblet squat, fast up', img: 'Barbell_Full_Squat', lightImg: 'Goblet_Squat', cue: 'Brace, exhale through the hardest part, knees over the toes, drive up hard.' },
  frontSquat: { name: 'Barbell front squat (rack)', lightName: 'Goblet squat, 3-second lower', img: 'Front_Barbell_Squat', lightImg: 'Goblet_Squat', cue: 'Elbows high, chest tall, sit between the heels, drive up.' },
  dbRdl: { name: 'DB Romanian deadlift', img: 'Stiff-Legged_Dumbbell_Deadlift', cue: 'Soft knees, push the hips back, DBs close to the legs, flat back; drive the hips through fast.' },
  bbRdl: { name: 'Barbell Romanian deadlift', lightName: 'DB Romanian deadlift', img: 'Romanian_Deadlift', lightImg: 'Stiff-Legged_Dumbbell_Deadlift', cue: 'Hips back, bar or DBs skim the legs, stop when the hamstrings are long, then snap the hips through.' },
  slRdl: { name: 'Single-leg DB Romanian deadlift', lightName: 'Kickstand DB Romanian deadlift', img: 'Kettlebell_One-Legged_Deadlift', cue: 'Square hips, long line from head to back heel; hold the rack lightly if you wobble.' },
  hipThrust: { name: 'Barbell hip thrust (shoulders on the bench)', lightName: 'Hip thrust (shoulders on the bench, DB on the hips)', img: 'Barbell_Hip_Thrust', cue: 'Chin tucked, ribs down, drive through the heels, squeeze hard at the top for a beat.' },
  bss: { name: 'Bulgarian split squat (rear foot on the bench)', lightName: 'DB step-up onto the bench', img: 'Split_Squat_with_Dumbbells', lightImg: 'Dumbbell_Step_Ups', cue: 'Most of the weight on the front foot, tall torso, push up through the front heel.' },
  revLunge: { name: 'DB reverse lunge', lightName: 'Split squat holding the rack', img: 'Dumbbell_Rear_Lunge', lightImg: 'Split_Squats', cue: 'Long step, front knee over the mid-foot, tall torso, push up through the front heel.' },
  calf: { name: 'Single-leg calf raise', img: 'Calf_Raise_On_A_Dumbbell', cue: 'Full range: heel low, pause at the top. Runner’s insurance.' },
  // core / carries / balance
  pallof: { name: 'Pallof press (band on the rack)', img: 'Pallof_Press', cue: 'Stand side-on to the band, press out and hold a breath; don’t let it turn you.' },
  deadBug: { name: 'Dead bug', img: 'Dead_Bug', cue: 'Low back stays heavy on the floor; exhale as the arm and leg reach.' },
  birdDog: { name: 'Bird-dog', img: null, cue: 'Slow, no wobble: reach long through the hand and the heel.' },
  chop: { name: 'Half-kneeling band chop', img: 'Standing_Cable_Wood_Chop', cue: 'Rotate through the ribs, hips stay square, exhale on the pull.' },
  plank: { name: 'Plank', lightName: 'Plank with hands on the bench', img: 'Plank', cue: 'Squeeze glutes, ribs down, breathe normally.' },
  sidePlank: { name: 'Side plank', lightName: 'Side plank from the knees', img: 'Side_Bridge', cue: 'Hips high, breathe normally, no holding the breath.' },
  suitcase: { name: 'Suitcase carry', img: 'Farmers_Walk', cue: 'One DB, stay tall, don’t lean away from the weight.' },
  farmer: { name: 'Farmer carry', img: 'Farmers_Walk', cue: 'Two heavy DBs, tall posture, short quick steps.' },
  balance: { name: 'Single-leg balance (soft pad or floor)', img: 'Balance_Board', cue: 'Soft knee, eyes on one spot.' }
};

// dose: d(sets, reps, note, sets30, reps30)
const d = (sets, reps, note, sets30, reps30) => ({ sets, reps, note: note || '', sets30, reps30 });
// one slot in a session: [tag, moveId, mainDose, lightDose, in30, restSec]
const W_A = [['W1', 'bikeWalk', d(1, '4 min', 'conversational', 1, '3 min'), d(1, '4 min', 'conversational', 1, '3 min'), true, 0], ['W2', 'pullApart', d(1, '15'), d(1, '15'), true, 0]];
const W_B = [['W1', 'bikeWalk', d(1, '4 min', '', 1, '3 min'), d(1, '4 min', '', 1, '3 min'), true, 0], ['W2', 'bwSquat', d(1, '10'), d(1, '10'), true, 0]];
const X_A = ['X1', 'stretchA', d(1, '30s each/side'), d(1, '30s each/side'), false, 0];
const X_B = ['X1', 'stretchB', d(1, '45s each/side'), d(1, '45s each/side'), false, 0];

const WEEKS = [
  { start: '', label: 'Week 1 · Foundation', note: 'Learn the moves and find your working weights.',
    A: [...W_A, ['W3', 'wgs', d(1, '4/side'), d(1, '4/side'), false, 0],
      ['P1', 'squatJump', d(3, '3', 'land soft, full reset', 2), d(3, '5', 'light DB: lower 3 s, stand up fast', 2), true, 60],
      ['A1', 'dbBench', d(4, '6', 'heavy, 2 in reserve', 3), d(3, '8', 'moderate, 2-3 in reserve', 3), true, 0],
      ['A2', 'dbRow', d(4, '6/side', 'heavy', 3), d(3, '8/side', 'moderate', 3), true, 90],
      ['B1', 'pushPress', d(3, '5', '', 3), d(3, '6', 'light DBs, small dip', 3), true, 0],
      ['B2', 'latPull', d(3, '10', '', 3), d(3, '10', '', 3), true, 90],
      ['C1', 'dbRdl', d(3, '8', 'moderate (a quality run may follow)'), d(3, '8', 'moderate'), false, 0],
      ['C2', 'facePull', d(2, '15'), d(2, '15'), false, 60],
      ['D1', 'pallof', d(2, '10/side', '', 2), d(2, '10/side', '', 2), true, 0],
      ['D2', 'deadBug', d(2, '8/side'), d(2, '6/side', 'slow'), false, 45], X_A],
    B: [...W_B, ['W3', 'monster', d(1, '10/side'), d(1, '10/side'), false, 0],
      ['P1', 'broadJump', d(3, '3', 'stick each landing', 2), d(5, '8s', 'seated, high resistance, easy pedalling between', 4), true, 75],
      ['A1', 'backSquat', d(4, '5', 'heavy, 2 in reserve', 3), d(3, '8', 'moderate: lower 3 s, stand up fast', 3), true, 0],
      ['A2', 'pushup', d(3, '8-12', 'stop 2 short of failure', 3), d(3, '8', '', 3), true, 120],
      ['B1', 'bbRdl', d(4, '6', 'heavy', 3), d(3, '8', 'moderate', 3), true, 0],
      ['B2', 'bbRow', d(3, '8', '', 3), d(3, '8', 'moderate DBs', 3), true, 120],
      ['C1', 'revLunge', d(3, '6/side', 'heavy'), d(3, '6/side', 'bodyweight or light DB'), false, 0],
      ['C2', 'balance', d(2, '30s/side'), d(2, '30s/side'), false, 60],
      ['D1', 'suitcase', d(2, '30s/side', 'heavy DB', 2), d(2, '30s/side', 'moderate DB', 2), true, 0],
      ['D2', 'sidePlank', d(2, '30s/side'), d(2, '20s/side'), false, 45], X_B] },
  { start: '', label: 'Week 2 · Variation', note: 'Same effort, new movements: swings, inverted rows, front squats and hip thrusts.',
    A: [...W_A, ['W3', 'catCow', d(1, '8'), d(1, '8'), false, 0],
      ['P1', 'dbSwing', d(3, '8', 'heavy DB, snappy hips', 2), d(3, '8', 'light DB, snappy hips', 2), true, 60],
      ['A1', 'bbBench', d(4, '6', 'heavy, 2 in reserve', 3), d(3, '8', 'moderate', 3), true, 0],
      ['A2', 'invRow', d(4, '8', '', 3), d(3, '6-8', 'bar high', 3), true, 90],
      ['B1', 'dbOhp', d(3, '8', '', 3), d(3, '8/side', 'light-moderate', 3), true, 0],
      ['B2', 'pullover', d(3, '10', '', 3), d(3, '10', 'light', 3), true, 90],
      ['C1', 'slRdl', d(3, '8/side', 'moderate (a quality run may follow)'), d(3, '8/side', 'light'), false, 0],
      ['C2', 'revFly', d(2, '15'), d(2, '15'), false, 60],
      ['D1', 'chop', d(2, '10/side', '', 2), d(2, '10/side', '', 2), true, 0],
      ['D2', 'birdDog', d(2, '6/side'), d(2, '6/side', 'slow'), false, 45], X_A],
    B: [...W_B, ['W3', 'glBridge', d(1, '10'), d(1, '10'), false, 0],
      ['P1', 'latBound', d(3, '3/side', 'stick each landing', 2), d(5, '8s', 'seated, high resistance', 4), true, 75],
      ['A1', 'frontSquat', d(4, '5', 'heavy, 2 in reserve', 3), d(3, '8', 'moderate', 3), true, 0],
      ['A2', 'dbRow', d(3, '8/side', '', 3), d(3, '8/side', 'moderate', 3), true, 120],
      ['B1', 'hipThrust', d(4, '8', 'heavy', 3), d(3, '10', 'moderate', 3), true, 0],
      ['B2', 'pushup', d(3, '8-12', '', 3), d(3, '8', '', 3), true, 120],
      ['C1', 'bss', d(3, '6/side', 'DBs'), d(3, '6/side', 'bodyweight or light DBs'), false, 0],
      ['C2', 'calf', d(2, '12/side'), d(2, '12/side'), false, 45],
      ['D1', 'farmer', d(2, '40s', 'heavy', 2), d(2, '40s', 'moderate', 2), true, 0],
      ['D2', 'sidePlank', d(2, '30s/side'), d(2, '20s/side'), false, 45], X_B] },
  { start: '', label: 'Week 3 · Build', note: 'Week 1’s lifts, heavier: one more set on the main pairs, a little more weight than week 1.',
    A: [...W_A, ['W3', 'wgs', d(1, '4/side'), d(1, '4/side'), false, 0],
      ['P1', 'squatJump', d(4, '3', 'land soft', 2), d(3, '5', 'fast up', 2), true, 60],
      ['A1', 'dbBench', d(5, '5', 'heavier than week 1', 3), d(4, '6', 'a little heavier than week 1', 3), true, 0],
      ['A2', 'dbRow', d(5, '5/side', 'heavier than week 1', 3), d(4, '6/side', 'a little heavier', 3), true, 90],
      ['B1', 'pushPress', d(4, '4', '', 3), d(3, '6', 'light DBs', 3), true, 0],
      ['B2', 'invRow', d(3, '8', '', 3), d(3, '6-8', 'bar high', 3), true, 90],
      ['C1', 'dbRdl', d(3, '8', 'moderate (a quality run may follow)'), d(3, '8', 'moderate'), false, 0],
      ['C2', 'facePull', d(2, '15'), d(2, '15'), false, 60],
      ['D1', 'pallof', d(2, '10/side', '', 2), d(2, '10/side', '', 2), true, 0],
      ['D2', 'plank', d(3, '30s'), d(3, '20s'), false, 45], X_A],
    B: [...W_B, ['W3', 'monster', d(1, '10/side'), d(1, '10/side'), false, 0],
      ['P1', 'broadJump', d(4, '3', 'stick each landing', 2), d(6, '8s', 'seated, high resistance', 4), true, 75],
      ['A1', 'backSquat', d(5, '4', 'heavier than week 1', 3), d(4, '6', 'a little heavier than week 1', 3), true, 0],
      ['A2', 'pushup', d(3, '8-12', '', 3), d(3, '8', '', 3), true, 120],
      ['B1', 'bbRdl', d(4, '5', 'heavier than week 1', 3), d(4, '6', 'a little heavier', 3), true, 0],
      ['B2', 'bbRow', d(4, '6', '', 3), d(3, '8', 'moderate DBs', 3), true, 120],
      ['C1', 'bss', d(3, '6/side', 'DBs'), d(3, '6/side', 'light DBs'), false, 0],
      ['C2', 'balance', d(2, '30s/side'), d(2, '30s/side'), false, 60],
      ['D1', 'suitcase', d(2, '30s/side', 'heavier DB', 2), d(2, '30s/side', 'moderate DB', 2), true, 0],
      ['D2', 'deadBug', d(2, '8/side'), d(2, '6/side', 'slow'), false, 45], X_B] },
  { start: '', label: 'Week 4 · Build 2', note: 'Week 2’s moves, heavier. On a busy week the 30-minute version is a perfectly good session.',
    A: [...W_A, ['W3', 'catCow', d(1, '8'), d(1, '8'), false, 0],
      ['P1', 'dbSwing', d(4, '8', 'heavy DB', 2), d(3, '8', 'light DB', 2), true, 60],
      ['A1', 'bbBench', d(5, '4', 'heavier than week 2', 3), d(4, '6', 'a little heavier', 3), true, 0],
      ['A2', 'invRow', d(4, '8', 'feet further forward = harder', 3), d(3, '8', 'bar high', 3), true, 90],
      ['B1', 'dbOhp', d(4, '6', '', 3), d(3, '8/side', '', 3), true, 0],
      ['B2', 'latPull', d(3, '10', '', 3), d(3, '10', '', 3), true, 90],
      ['C1', 'slRdl', d(3, '8/side', 'moderate (a quality run may follow)'), d(3, '8/side', 'light'), false, 0],
      ['C2', 'revFly', d(2, '15'), d(2, '15'), false, 60],
      ['D1', 'chop', d(2, '10/side', '', 2), d(2, '10/side', '', 2), true, 0],
      ['D2', 'deadBug', d(2, '8/side'), d(2, '6/side', 'slow'), false, 45], X_A],
    B: [...W_B, ['W3', 'glBridge', d(1, '10'), d(1, '10'), false, 0],
      ['P1', 'latBound', d(4, '3/side', '', 2), d(6, '8s', 'seated, high resistance', 4), true, 75],
      ['A1', 'frontSquat', d(5, '4', 'heavier than week 2', 3), d(4, '6', 'a little heavier', 3), true, 0],
      ['A2', 'dbRow', d(4, '6/side', 'heavy', 3), d(3, '8/side', '', 3), true, 120],
      ['B1', 'hipThrust', d(4, '6', 'heavier than week 2', 3), d(4, '8', 'a little heavier', 3), true, 0],
      ['B2', 'pushup', d(3, '8-12', '', 3), d(3, '8', '', 3), true, 120],
      ['C1', 'revLunge', d(3, '6/side', 'heavy'), d(3, '6/side', 'light DB'), false, 0],
      ['C2', 'calf', d(2, '12/side'), d(2, '12/side'), false, 45],
      ['D1', 'farmer', d(2, '40s', 'heavier', 2), d(2, '40s', 'moderate', 2), true, 0],
      ['D2', 'sidePlank', d(2, '30s/side'), d(2, '20s/side'), false, 45], X_B] },
  { start: '', label: 'Week 5 · Deload', note: 'Lighter week before the next month: 2 sets, about 70% of last week’s weights, crisp reps. Leave every session feeling better than you started.',
    A: [...W_A, ['W3', 'wgs', d(1, '4/side'), d(1, '4/side'), false, 0],
      ['P1', 'squatJump', d(2, '3', 'easy, crisp', 2), d(2, '5', 'fast up, light', 2), true, 60],
      ['A1', 'dbBench', d(2, '6', '~70% of last week', 2), d(2, '8', '~70% of last week', 2), true, 0],
      ['A2', 'dbRow', d(2, '6/side', '~70%', 2), d(2, '8/side', '~70%', 2), true, 90],
      ['B1', 'pushPress', d(2, '5', 'light', 2), d(2, '6', 'light', 2), true, 0],
      ['B2', 'facePull', d(2, '15', '', 2), d(2, '15', '', 2), true, 60],
      ['D1', 'pallof', d(2, '10/side', '', 2), d(2, '10/side', '', 2), true, 0],
      ['D2', 'deadBug', d(2, '8/side'), d(2, '6/side'), false, 45], X_A],
    B: [...W_B, ['W3', 'monster', d(1, '10/side'), d(1, '10/side'), false, 0],
      ['P1', 'broadJump', d(2, '3', 'easy, crisp', 2), d(4, '8s', 'seated', 3), true, 75],
      ['A1', 'backSquat', d(2, '5', '~70% of last week', 2), d(2, '8', '~70%', 2), true, 0],
      ['A2', 'pushup', d(2, '8', '', 2), d(2, '8', '', 2), true, 90],
      ['B1', 'bbRdl', d(2, '6', '~70%', 2), d(2, '8', '~70%', 2), true, 0],
      ['B2', 'invRow', d(2, '8', '', 2), d(2, '6-8', 'bar high', 2), true, 90],
      ['C2', 'balance', d(2, '30s/side'), d(2, '30s/side'), false, 45],
      ['D1', 'suitcase', d(2, '30s/side', '', 2), d(2, '30s/side', '', 2), true, 0], X_B] }
];
const BLOCK = { name: 'Home strength + power program', start: '', end: '' };
// Week 1 begins on the Monday on/before `date`; every later week follows seven days after the previous one.
function setStart(date) {
  const d0 = /^\d{4}-\d{2}-\d{2}$/.test(String(date || '')) ? date : new Date().toISOString().slice(0, 10);
  const dow = (new Date(Date.parse(d0 + 'T00:00:00Z')).getUTCDay() + 6) % 7;   // Monday = 0
  const mon = addDays(d0, -dow);
  WEEKS.forEach((w, i) => { w.start = addDays(mon, 7 * i); });
  BLOCK.start = WEEKS[0].start; BLOCK.end = addDays(WEEKS[WEEKS.length - 1].start, 6);
}
const TITLES = { A: 'Home strength A: upper strength + power', B: 'Home strength B: lower strength + power' };
const FOCUS = {
  A: 'Heavy presses and pulls, a leg-power primer and a moderate hinge (a quality run may follow the next day).',
  B: 'The heavy leg day of the week: power first, then squat and hinge (about 48 h before a weekend long run).'
};
const NOTES = {
  main: 'Power first while you are fresh, then heavy compound sets that stop 2 reps short of failure. When every set reaches the target reps, add 5 lb to the bar or go up one DB size next time. No conditioning finisher: classes and hard runs already cover that.',
  light: 'Power moves are fast-up and low-impact. Strength sets: 6-8 reps with 2-3 in the tank, up one DB size when every set feels smooth. Exhale on the effort; if anything hurts, use the lighter option or skip the move. If you work with a trainer, their loads and swaps win.'
};

function addDays(s, n) { return new Date(Date.parse(s + 'T00:00:00Z') + n * 864e5).toISOString().slice(0, 10); }
// Which week of the block a date falls in (0-based). Before the block -> 0; after it -> the last week, flagged `due` (next month not written yet).
function weekIndexFor(date) {
  const day = date || new Date().toISOString().slice(0, 10);
  let i = 0; for (let k = 0; k < WEEKS.length; k++) if (day >= WEEKS[k].start) i = k;
  return i;
}
function nextMonthDue(date) { return !!date && date > BLOCK.end; }

// One session for one person, in the strength-coach library schema: {title, trainerNotes, exercises:[{name,sets,reps,weightNote,restSec,formNotes,img}]}.
function sessionFor(who, key, minutes, date) {
  const w = WEEKS[weekIndexFor(date)], slots = w && w[key]; if (!slots) return null;
  const short = minutes === 30;
  const exercises = slots.filter(s => !short || s[4]).map(([tag, id, mainDose, lightDose, , rest]) => {
    const m = M[id], dd = who === 'light' ? lightDose : mainDose;
    return {
      name: (m.warm ? '' : tag + ' ') + ((who === 'light' && m.lightName) || m.name),
      sets: short && dd.sets30 ? dd.sets30 : dd.sets,
      reps: short && dd.reps30 ? dd.reps30 : dd.reps,
      weightNote: dd.note || '',
      restSec: rest || null,
      formNotes: m.cue,
      img: (who === 'light' && m.lightImg) || m.img || null
    };
  });
  const day = key === 'A' ? 'Tue' : 'Thu';
  return {
    key, day, minutes: short ? 30 : 60, week: w.label, weekStart: w.start, title: TITLES[key] + (short ? ' (30 min)' : ' (60 min)'),
    trainerNotes: 'Home session, ' + day + '. ' + FOCUS[key].replace(/ \([^)]*\)\.$/, '.') + ' Paired moves (A1/A2): alternate A1 and A2 to save time. ' + NOTES[who],
    exercises
  };
}
function allFor(who, date) { return [].concat(...['A', 'B'].map(k => [sessionFor(who, k, 60, date), sessionFor(who, k, 30, date)])); }

// Compact week for the Lift tab: both doses side by side, 30-min flags kept (the client derives the short version).
function weekView(i) {
  const w = WEEKS[i]; if (!w) return null;
  const sess = key => ({
    key, day: key === 'A' ? 'Tue' : 'Thu', date: addDays(w.start, key === 'A' ? 1 : 3), title: TITLES[key], focus: FOCUS[key],
    moves: w[key].map(([tag, id, mainDose, lightDose, in30, rest]) => { const m = M[id]; return { tag, warm: !!m.warm, power: !!m.power, name: m.name, lightName: m.lightName || null, img: m.img || null, lightImg: m.lightImg || null, cue: m.cue, in30: !!in30, rest: rest || 0, main: mainDose, light: lightDose }; })
  });
  return { i, start: w.start, label: w.label, note: w.note, A: sess('A'), B: sess('B') };
}
function weekHeaders() { return WEEKS.map((w, i) => ({ i, start: w.start, label: w.label })); }
// Every image id the program uses (the frames to self-host).
function imageIds() { const s = new Set(); Object.values(M).forEach(m => { if (m.img) s.add(m.img); if (m.lightImg) s.add(m.lightImg); }); return [...s].sort(); }

setStart(process.env.HOME_PROGRAM_START);   // apps call setStart() again with their own configured date

module.exports = { EQUIPMENT, BLOCK, WEEKS, NOTES, setStart, sessionFor, allFor, weekIndexFor, nextMonthDue, weekView, weekHeaders, imageIds };
