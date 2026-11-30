import {
  Stethoscope, Bone, HeartPulse, Pill, Microscope, Bug, HeartHandshake,
  Radiation, Smile, Dumbbell, FlaskConical, Atom, TestTube, TestTubes, Eye,
  Salad, Leaf, Accessibility, Mic, Ear, Globe, Users, Wind, ClipboardList,
  Cpu, Droplets, Worm, Scale, Calculator, Briefcase, TrendingUp, Landmark,
  Cog, Zap, HardHat, Laptop, Vote, RadioTower, Brain, ScanFace, Baby,
  GraduationCap,
} from "lucide-react";

// Program id → lucide icon. Emoji program icons rendered as empty boxes on
// the pre-2020 Androids much of this market carries — SVGs render everywhere,
// and the per-program color field already in the data does the differentiating.
const DISCIPLINE_ICONS = {
  medicine: Stethoscope,
  anatomy: Bone,
  physiology: HeartPulse,
  pharmacology: Pill,
  pathology: Microscope,
  microbiology: Bug,
  nursing: HeartHandshake,
  radiography: Radiation,
  dentistry: Smile,
  physiotherapy: Dumbbell,
  biochemistry: FlaskConical,
  "basic-sciences": Atom,
  mls: TestTubes,
  optometry: Eye,
  nutrition: Salad,
  "env-health": Leaf,
  prosthetics: Accessibility,
  "speech-therapy": Mic,
  audiology: Ear,
  "public-health": Globe,
  "community-health": Users,
  "anaesthesia-tech": Wind,
  "health-info": ClipboardList,
  cytotechnology: TestTube,
  "biomedical-eng": Cpu,
  haematology: Droplets,
  parasitology: Worm,
  law: Scale,
  accounting: Calculator,
  "business-admin": Briefcase,
  economics: TrendingUp,
  "banking-finance": Landmark,
  "mech-eng": Cog,
  "elect-eng": Zap,
  "civil-eng": HardHat,
  "computer-science": Laptop,
  "political-science": Vote,
  "mass-comm": RadioTower,
  psychology: Brain,
  dermatology: ScanFace,
  paediatrics: Baby,
};

export function disciplineIcon(programId) {
  return DISCIPLINE_ICONS[programId] || GraduationCap;
}

// Hex → rgba tint for icon tiles ("#ef4444", 0.12) — tiles pick up the
// program's color instead of the flat gold wash.
export function hexA(hex, alpha) {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || "").trim());
  if (!m) return `rgba(255,215,0,${alpha})`;
  const n = parseInt(m[1], 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${alpha})`;
}
