// SPDX-License-Identifier: GPL-2.0-or-later
use powerpc_ir::{Region, Register};

/// Register decisions for a possible continuation from A to B.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Fallthrough {
    /// Use the first result instead of reading its register again.
    pub forward: bool,
    /// Defer A's write to this register until B overwrites it. Every exit
    /// before that overwrite must publish A's value, including a load miss.
    /// Direct entry at B never has a pending write.
    pub delayed: Option<Register>,
}

/// A region and its own register decisions, kept together to prevent mixing plans.
#[derive(Clone, Copy, Debug)]
pub struct Plan {
    region: Region,
    edge: Fallthrough,
}

impl Plan {
    /// Materialize every block's result and read every input from guest state.
    #[must_use]
    pub fn baseline(region: Region) -> Self {
        Self {
            region,
            edge: Fallthrough {
                forward: false,
                delayed: None,
            },
        }
    }

    /// Carry one live value across the only internal edge.
    ///
    /// Forwarding the input and delaying the output are independent.
    /// Only a completed second operation can retire a pending write.
    /// An input encoded as RA=0 denotes literal zero, even after writing r0.
    #[must_use]
    pub fn optimized(region: Region) -> Self {
        let dirty = region.first().destination;
        let next = region.second();
        Self {
            region,
            edge: Fallthrough {
                forward: next.source() == Some(dirty),
                delayed: (next.destination() == dirty).then_some(dirty),
            },
        }
    }

    /// Validated instructions and control flow.
    #[must_use]
    pub fn region(&self) -> Region {
        self.region
    }

    /// Decisions for A continuing into B. Direct entry at B must always
    /// read B's own source.
    #[must_use]
    pub fn fallthrough(&self) -> Fallthrough {
        self.edge
    }
}

#[cfg(test)]
mod tests {
    use super::Plan;
    use powerpc_ir::Region;

    #[test]
    fn all_source_and_destination_aliases() {
        for dirty in 0..32 {
            for source in 0..32 {
                for destination in 0..32 {
                    for opcode in [14, 32] {
                        let program = [
                            0x3800_0001 | dirty << 21,
                            0x4182_000c,
                            (opcode << 26) | (destination << 21) | (source << 16) | 0xffff,
                            0x4800_0010,
                        ];
                        let region = Region::decode(0x1000, program).unwrap();
                        let edge = Plan::optimized(region).fallthrough();
                        assert_eq!(edge.forward, source != 0 && source == dirty);
                        assert_eq!(
                            edge.delayed,
                            (dirty == destination).then_some(region.first().destination)
                        );
                        let control = Plan::baseline(region).fallthrough();
                        assert!(!control.forward && control.delayed.is_none());
                    }
                }
            }
        }
    }
}
