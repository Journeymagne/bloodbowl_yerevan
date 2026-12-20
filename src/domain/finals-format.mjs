export const playoffSizes = [4, 8, 16];
export const minFinalsRounds = (size = 8) => size ? Math.log2(size) : 0;

// Fold each seed against its complement. The resulting order is shared by
// the draw, the attendance preview and the placeholders for future winners.
export function bracketStages(size = 8) {
  if (!playoffSizes.includes(size)) return [];
  let seeds = [1, 2];
  while (seeds.length < size) {
    const sum = seeds.length * 2 + 1;
    seeds = seeds.flatMap(seed => [seed, sum - seed]);
  }
  return ["R", "Q", "S", "F"].slice(-minFinalsRounds(size)).map(value => {
    const slots = Array.from({length: seeds.length / 2}, (_, i) => value === "F" ? value : value + (i + 1));
    const sources = Object.fromEntries(slots.map((slot, i) => [slot, seeds.slice(i * 2, i * 2 + 2)]));
    seeds = slots;
    return { value, slots, sources };
  });
}
