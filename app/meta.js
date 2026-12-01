// Display labels for markets whose question/outcome names are not stored on chain.
// Price markets (oracle) get their question from the on-chain strike and expiry instead.
export const META = {
  EkN6oZnQqxA1vUU1qXCVNnjxLrWiEgfKrapQFFaD2C6L: {
    q: "SOL/USD at 8 Dec 2026 20:00 UTC?",
    outcomes: ["Below $70", "$70 to $76", "Above $76"],
    note: "Manual market: the creator resolves it from the Pyth SOL/USD price at 8 Dec 20:00 UTC.",
  },
};
