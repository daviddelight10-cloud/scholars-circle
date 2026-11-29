// Curated first-win quiz banks for the onboarding micro-session.
// 3 high-yield, confidence-building MCQs per area — deliberately achievable,
// each with a one-line teaching explanation. Matched to the user's courses.
// Content is static so the quiz works offline with zero latency.

const BANKS = {
  anatomy: [
    {
      q: "A patient can't abduct their arm past 15° after a shoulder injury. Which nerve is most likely damaged?",
      options: ["Axillary nerve", "Radial nerve", "Median nerve", "Ulnar nerve"],
      answer: 0,
      why: "The axillary nerve supplies the deltoid — the prime abductor from 15° to 90°. (The first 15° is supraspinatus, so 'can't even start' would point elsewhere.)",
    },
    {
      q: "Which structure forms the posterior boundary of the omental (epiploic) foramen?",
      options: ["Inferior vena cava", "Hepatoduodenal ligament", "Caudate lobe of liver", "Duodenum"],
      answer: 0,
      why: "The IVC is posterior, the hepatoduodenal ligament (portal triad) anterior — a classic exam pairing worth memorising as a unit.",
    },
    {
      q: "The brachial plexus is formed from the ventral rami of which spinal levels?",
      options: ["C5–T1", "C3–C7", "C4–C8", "T1–T5"],
      answer: 0,
      why: "C5–T1 — remember it as the hand-out 'army' of nerves: roots, trunks, divisions, cords, branches.",
    },
  ],
  physiology: [
    {
      q: "Which ion is most responsible for the resting membrane potential of a typical neuron?",
      options: ["K⁺", "Na⁺", "Ca²⁺", "Cl⁻"],
      answer: 0,
      why: "The membrane at rest is far more permeable to K⁺, so the potential sits near the K⁺ equilibrium (~ −70 to −90 mV).",
    },
    {
      q: "The plateau phase of the cardiac action potential is mainly sustained by influx of:",
      options: ["Ca²⁺", "Na⁺", "K⁺", "Cl⁻"],
      answer: 0,
      why: "Slow L-type Ca²⁺ channels keep the cell depolarised — it's why cardiac muscle can't tetanise and the heart relaxes between beats.",
    },
    {
      q: "Filtration at the glomerulus is driven most directly by:",
      options: ["Glomerular capillary hydrostatic pressure", "Plasma oncotic pressure", "Bowman's capsule pressure", "Renal plasma flow"],
      answer: 0,
      why: "Net filtration pressure = hydrostatic pushing out − oncotic pulling in − capsular pushing back. Hydrostatic is the driver.",
    },
  ],
  pharmacology: [
    {
      q: "Propranolol lowers heart rate by acting on which receptor?",
      options: ["β₁", "α₁", "β₂", "Muscarinic M₂"],
      answer: 0,
      why: "β₁-blockade slows the SA node. (It's non-selective, so β₂ effects like bronchospasm are the classic contraindication in asthma.)",
    },
    {
      q: "Which antibiotic class inhibits bacterial cell-wall synthesis?",
      options: ["Penicillins", "Macrolides", "Aminoglycosides", "Tetracyclines"],
      answer: 0,
      why: "Penicillins block transpeptidation of peptidoglycan. The others hit protein synthesis at the ribosome instead.",
    },
    {
      q: "First-pass metabolism primarily reduces oral bioavailability in the:",
      options: ["Liver", "Stomach", "Kidney", "Lung"],
      answer: 0,
      why: "Portal blood hits hepatic enzymes before systemic circulation — the reason some drugs (e.g. GTN) aren't given orally.",
    },
  ],
  biochemistry: [
    {
      q: "The rate-limiting enzyme of glycolysis is:",
      options: ["Phosphofructokinase-1", "Hexokinase", "Pyruvate kinase", "Aldolase"],
      answer: 0,
      why: "PFK-1 is the committed step — inhibited by ATP/citrate, activated by AMP and fructose-2,6-bisphosphate.",
    },
    {
      q: "Which vitamin deficiency causes scurvy?",
      options: ["Vitamin C", "Vitamin B₁₂", "Vitamin D", "Vitamin K"],
      answer: 0,
      why: "Without vitamin C, proline and lysine aren't hydroxylated — collagen can't form stable triple helices, so vessels and gums weaken.",
    },
    {
      q: "The urea cycle takes place in which cellular compartments?",
      options: ["Mitochondria and cytosol", "Mitochondria only", "Cytosol only", "Endoplasmic reticulum"],
      answer: 0,
      why: "It starts in the mitochondrion (carbamoyl phosphate) and finishes in the cytosol — a favourite 'split-location' exam fact.",
    },
  ],
  generic: [
    {
      q: "Active recall — testing yourself instead of re-reading — improves long-term retention roughly how much compared with passive review?",
      options: ["Far more — it's one of the strongest effects in learning science", "Slightly more", "About the same", "It actually works worse"],
      answer: 0,
      why: "Retrieval practice consistently outperforms re-reading in controlled studies — it's the engine of this entire app.",
    },
    {
      q: "Spaced repetition works because reviewing just before you forget:",
      options: ["Strengthens the memory trace each time", "Reduces total study time to zero", "Only helps for cramming", "Works only for simple facts"],
      answer: 0,
      why: "Each successful retrieval at the edge of forgetting flattens the decay curve — intervals get longer, memory gets stronger.",
    },
    {
      q: "Which study session structure produces the best retention for a fixed total time?",
      options: ["Short sessions spread across days", "One long session the night before", "Re-reading notes repeatedly", "Highlighting key passages"],
      answer: 0,
      why: "Distributed practice beats massed practice robustly — exactly why your daily plan here is small but daily.",
    },
  ],
};

// Keyword match from a course/subject name to a bank.
const KEYWORDS = [
  [/\banat|histology|embryology/i, "anatomy"],
  [/physiol/i, "physiology"],
  [/pharmac/i, "pharmacology"],
  [/biochem|chemistry/i, "biochemistry"],
];

export function pickSampleQuiz(subjects = []) {
  for (const s of subjects) {
    for (const [re, bank] of KEYWORDS) {
      if (re.test(s)) {
        return { subject: s, questions: BANKS[bank] };
      }
    }
  }
  return { subject: null, questions: BANKS.generic };
}
