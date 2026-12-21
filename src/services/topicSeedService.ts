import type { DriveMemoryEntry, TopicMode } from '../types/index.ts';

/**
 * Curated pool of concrete, non-cliché domains for DriveEnglish anti-loop coaching.
 * Deliberately excludes food, diets, recipes, restaurants, workouts, gym, and weight loss.
 */
const SEED_TOPIC_POOL: Record<Exclude<TopicMode, 'custom'>, string[]> = {
  random: [
    'container shipping and maritime choke points',
    'night trains versus short-haul aviation in Europe',
    'brutalist architecture and urban identity',
    'behavioral economics of subscription traps',
    'low-Earth orbital debris and satellite regulation',
    'museum artifact provenance and restitution',
    'submarine fiber-optic cables and internet resilience',
    'urban noise design and quiet cities',
    'alpine tunnel engineering and cross-border logistics',
    'industrial design of everyday tools',
    'public libraries as modern civic infrastructure',
    'open-source software versus proprietary ecosystems',
    'aviation cockpit checklists and human error',
    'demographic aging and pension systems',
    'time-zone politics and daylight saving trade-offs',
    'water desalination and coastal energy grids',
    'micro-grids and decentralized electricity storage',
    'music copyright and sampling ethics',
    'autonomous freight corridors on highways',
    'city congestion pricing and public transit funding',
    'digital privacy versus fraud prevention',
    'archival preservation of digital culture',
    'rare-earth mineral supply chains',
    'remote work and hollowed-out downtown offices',
  ],
  news: [
    'global semiconductor export controls and industrial policy',
    'central bank interest-rate divergence and currency pressure',
    'European defense procurement and joint manufacturing',
    'AI copyright lawsuits and media licensing deals',
    'energy grid bottlenecks for new data centers',
    'commercial shipping rerouting and insurance costs',
    'housing affordability and municipal zoning reform',
    'electric vehicle tariffs and battery supply localization',
    'undersea infrastructure security in Northern Europe',
    'antitrust enforcement against dominant tech platforms',
    'aging workforces and skilled immigration policies',
    'sovereign cloud rules and cross-border data flows',
  ],
  business: [
    'capital allocation during high interest rates',
    'single-supplier risk versus multi-sourcing costs',
    'regulatory compliance as a competitive moat',
    'pricing power versus customer churn in SaaS',
    'hostile takeovers and board governance incentives',
    'nearshoring factories versus Asian scale efficiency',
    'founder-led companies versus professional CEOs',
    'insurance underwriting for extreme weather risks',
    'negotiating long-term fixed contracts under inflation',
    'private equity roll-ups of family businesses',
    'patent litigation strategies in hardware markets',
    'working capital discipline in manufacturing',
  ],
  society: [
    'car-free city centers and small-business foot traffic',
    'algorithmic news feeds and local journalism survival',
    'cross-border rail ticketing and European travel friction',
    'shifting norms around cashless payments and privacy',
    'multigenerational housing and urban loneliness',
    'right-to-repair laws for consumer electronics',
    'trust in public broadcasters versus independent podcasts',
    'school smartphone bans and parental expectations',
    'workweek flexibility and evening burnout culture',
    'airport security theater versus biometric fast lanes',
    'public transit punctuality and civic trust',
    'tourism caps in historic European cities',
  ],
};

export const DEFAULT_FORBIDDEN_GRAVITY_WELLS = [
  'food',
  'diets',
  'recipes',
  'restaurants',
  'workouts',
  'gym routines',
  'weight loss',
];

function normalizeTerm(s: string): string {
  return s.toLowerCase().trim();
}

function isTopicBlocked(topic: string, bannedTerms: string[]): boolean {
  const lower = normalizeTerm(topic);
  return bannedTerms.some((term) => {
    const clean = normalizeTerm(term);
    return clean.length >= 3 && (lower.includes(clean) || clean.includes(lower));
  });
}

/**
 * Draws 3 distinct, non-cliché seed topics avoiding recently covered and banned topics.
 */
export function pickSessionSeedTopics(
  mode: TopicMode,
  bannedTerms: string[] = [],
  customTopic?: string
): string[] {
  if (mode === 'custom' && customTopic?.trim()) {
    const clean = customTopic.trim();
    return [
      `${clean}: core mechanics and real-world trade-offs`,
      `${clean}: regulatory, legal, or economic incentives`,
      `${clean}: cultural impact and second-order consequences`,
    ];
  }

  const primaryPool = SEED_TOPIC_POOL[mode === 'custom' ? 'random' : mode] || SEED_TOPIC_POOL.random;
  const fallbackPool = SEED_TOPIC_POOL.random;

  const eligiblePrimary = primaryPool.filter((t) => !isTopicBlocked(t, bannedTerms));
  const pool =
    eligiblePrimary.length >= 3
      ? [...eligiblePrimary]
      : [...eligiblePrimary, ...fallbackPool.filter((t) => !isTopicBlocked(t, bannedTerms))];

  const source = pool.length >= 3 ? pool : [...primaryPool];

  // Fisher-Yates shuffle
  for (let i = source.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [source[i], source[j]] = [source[j], source[i]];
  }

  return Array.from(new Set(source)).slice(0, 3);
}

/**
 * Formats the last 3 to 5 drives into a compact anti-repeat summary string for the system prompt.
 */
export function formatRecentHistorySummary(memories: DriveMemoryEntry[]): string {
  const recent = memories.slice(0, 5);
  if (recent.length === 0) {
    return 'None yet (first recorded drive).';
  }

  return recent
    .map((m, idx) => {
      const dateShort = m.date ? m.date.slice(0, 10) : `Drive-${idx + 1}`;
      const topics = m.covered_topics.slice(0, 4).join(', ') || 'general';
      const angles = m.angles.slice(0, 3).join(', ');
      const followUp = m.follow_up ? ` | follow-up: ${m.follow_up}` : '';
      return `[${dateShort}] topics: ${topics}${angles ? ` | angles: ${angles}` : ''}${followUp}`;
    })
    .join('; ');
}

/**
 * Builds the initial BANNED_THIS_SESSION list from recent drive memories + default gravity wells
 * (unless the user explicitly requested a forbidden well in customTopic).
 */
export function buildInitialBannedTopics(
  memories: DriveMemoryEntry[],
  mode: TopicMode,
  customTopic?: string
): string[] {
  const customLower = mode === 'custom' ? normalizeTerm(customTopic || '') : '';

  const banned = new Set<string>();

  for (const well of DEFAULT_FORBIDDEN_GRAVITY_WELLS) {
    if (!customLower || !customLower.includes(well.split(' ')[0])) {
      banned.add(well);
    }
  }

  for (const mem of memories.slice(0, 5)) {
    for (const t of mem.covered_topics || []) {
      const clean = t.trim();
      if (clean && (!customLower || !customLower.includes(normalizeTerm(clean)))) {
        banned.add(clean);
      }
    }
    for (const b of mem.banned_next || []) {
      const clean = b.trim();
      if (clean && (!customLower || !customLower.includes(normalizeTerm(clean)))) {
        banned.add(clean);
      }
    }
  }

  return Array.from(banned).slice(0, 24);
}
