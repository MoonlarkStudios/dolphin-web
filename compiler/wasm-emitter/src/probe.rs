// SPDX-License-Identifier: GPL-2.0-or-later
use dolphin_web_compiler::{CapacityError, Output};
use powerpc_ir::{Address, Register, Second};
use region_optimizer::Plan;

use crate::body::Body;
use crate::word_load;

/// Optional execution counters. A plain module contains no counter accesses.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Instrumentation {
    /// Emit only the guest program and its guards.
    None,
    /// Count actual GPR reads and writes in two extra words.
    RegisterTraffic,
}

// Word positions in the test interpreter's 248-word state, followed by
// the separate next PC, signed cycle budget and optional counters.
#[derive(Clone, Copy)]
struct Slot(i32);

const CR: Slot = Slot(32);
const MSR: Slot = Slot(37);
const EXCEPTIONS: Slot = Slot(46);
const PC: Slot = Slot(47);
const NPC: Slot = Slot(248);
const BUDGET: Slot = Slot(249);
const LOADS: Slot = Slot(250);
const STORES: Slot = Slot(251);

impl Slot {
    fn register(reg: Register) -> Self {
        Self(i32::from(reg.index()))
    }
}

#[repr(i32)]
enum Exit {
    Refused = 0,
    Taken = 1,
    Budget = 2,
    Completed = 3,
    RetryLoad = 4,
}

type Result = core::result::Result<(), CapacityError>;

struct Probe<'a> {
    body: Body<'a>,
    instrumentation: Instrumentation,
}

/// Emit a complete standalone Wasm module into a fresh job's output.
///
/// The host initializes exported memory before calling `run() -> i32`.
/// Status 0 refuses without touching any state, 1 takes the conditional
/// branch, 2 stops before the second block, and 3 completes that block.
/// Status 4 leaves the load for the caller at B without charging B.
///
/// For `lwz`, words 252 and 253 give the aligned guest start and byte
/// length of a read-only MEM1 snapshot at byte 1024. Only aligned words
/// entirely inside the snapshot execute. A zero length disables the fast path.
///
/// # Errors
///
/// Insufficient staging or publication space rejects the whole job.
pub fn emit_probe(
    plan: Plan,
    instrumentation: Instrumentation,
    scratch: &mut [u8],
    output: &mut Output<'_>,
) -> core::result::Result<(), CapacityError> {
    let mut probe = Probe {
        body: Body::new(scratch),
        instrumentation,
    };
    probe.program(plan)?;
    probe.body.finish(output)
}

impl Probe<'_> {
    fn address(&mut self, slot: Slot) -> Result {
        self.body.constant(4 * slot.0)
    }

    fn load(&mut self, slot: Slot) -> Result {
        self.address(slot)?;
        self.body.load_word(0)
    }

    fn store(&mut self) -> Result {
        self.body.bytes(&[0x36, 2, 0]) // i32.store align=4
    }

    fn increment(&mut self, slot: Slot, amount: i32) -> Result {
        self.address(slot)?;
        self.load(slot)?;
        self.body.constant(amount)?;
        self.body.bytes(&[0x6a])?; // i32.add
        self.store()
    }

    fn count(&mut self, counter: Slot) -> Result {
        if self.instrumentation == Instrumentation::RegisterTraffic {
            self.increment(counter, 1)?;
        }
        Ok(())
    }

    fn operand(&mut self, source: Option<Register>) -> Result {
        if let Some(reg) = source {
            self.load(Slot::register(reg))?;
            self.count(LOADS)
        } else {
            self.body.constant(0)
        }
    }

    fn commit_first(&mut self, reg: Register) -> Result {
        self.address(Slot::register(reg))?;
        self.body.bytes(&[0x20, 0])?; // local.get first result
        self.store()?;
        self.count(STORES)
    }

    fn exit(&mut self, target: Address, reason: Exit) -> Result {
        for slot in [PC, NPC] {
            self.address(slot)?;
            self.body.constant(target.get() as i32)?;
            self.store()?;
        }
        self.body.constant(reason as i32)?;
        self.body.bytes(&[0x0f]) // return
    }

    fn exhausted(&mut self) -> Result {
        self.load(BUDGET)?;
        self.body.constant(0)?;
        self.body.bytes(&[0x4c]) // i32.le_s
    }

    fn refuse_if(&mut self) -> Result {
        self.body.bytes(&[0x04, 0x40])?; // if
        self.body.constant(Exit::Refused as i32)?;
        self.body.bytes(&[0x0f, 0x0b]) // return, end
    }

    fn program(&mut self, plan: Plan) -> Result {
        let region = plan.region();
        let locals = match region.second() {
            Second::AddImmediate(_) => 1,
            Second::LoadWord(_) => word_load::LOCAL_COUNT,
        };
        self.body.bytes(&[1, locals, 0x7f])?; // i32 locals, first result in local 0
        self.load(EXCEPTIONS)?;
        self.refuse_if()?;
        self.exhausted()?;
        self.refuse_if()?;
        self.load(MSR)?;
        self.body.constant(0x31)?;
        self.body.bytes(&[0x71])?; // i32.and
        self.body.constant(0x30)?;
        self.body.bytes(&[0x47])?; // i32.ne
        self.refuse_if()?;

        // The two predecessors leave a single operand on the stack for B.
        // Direct entry has no value from A, even on a reused instance.
        self.address(Slot::register(region.second().destination()))?;
        self.load(PC)?;
        self.body.constant(region.entry().get() as i32)?;
        self.body.bytes(&[0x46])?; // i32.eq
        if let Second::LoadWord(_) = region.second() {
            // A load can exit before B commits. Remember which entry ran
            // so the miss path never has to reload and compare PC.
            self.body.bytes(&[0x22, word_load::FROM_A])?; // local.tee
        }
        self.body.bytes(&[0x04, 0x7f])?; // if (result i32)
        self.emit_first(plan)?;
        self.body.bytes(&[0x05])?; // else
        self.load(PC)?;
        self.body.constant(region.fallthrough().get() as i32)?;
        self.body.bytes(&[0x47])?;
        self.refuse_if()?;
        self.operand(region.second().source())?;
        self.body.bytes(&[0x0b])?; // end

        self.body
            .constant(i32::from(region.second().displacement()))?;
        self.body.bytes(&[0x6a])?; // i32.add wraps for both addi and the effective address
        if let Second::LoadWord(_) = region.second() {
            self.guarded_load(plan)?;
        }
        self.store()?;
        self.count(STORES)?;
        self.increment(BUDGET, -2)?;
        self.exit(region.exit(), Exit::Completed)?;
        self.body.bytes(&[0x0b])
    }

    fn guarded_load(&mut self, plan: Plan) -> Result {
        word_load::outside_window(&mut self.body)?;
        self.body.bytes(&[0x04, 0x40])?; // if the load needs Dolphin
        // Only A can have a pending result and needs to advance PC/NPC.
        // Direct entry preserves even the old NPC.
        self.body.bytes(&[0x20, word_load::FROM_A])?; // local.get
        self.exit_if(
            plan.region().fallthrough(),
            Exit::RetryLoad,
            plan.fallthrough().delayed,
        )?;
        self.body.constant(Exit::RetryLoad as i32)?;
        self.body.bytes(&[0x0f, 0x0b])?; // return, end
        word_load::read_big_endian(&mut self.body)
    }

    fn emit_first(&mut self, plan: Plan) -> Result {
        let region = plan.region();
        let first = region.first();
        let edge = plan.fallthrough();
        self.operand(first.source)?;
        self.body.constant(i32::from(first.immediate))?;
        self.body.bytes(&[0x6a, 0x21, 0])?; // i32.add, local.set 0
        self.increment(BUDGET, -2)?;
        if edge.delayed.is_none() {
            self.commit_first(first.destination)?;
        }

        self.load(CR)?;
        self.body.constant(region.condition().mask as i32)?;
        self.body.bytes(&[0x71])?;
        if !region.condition().set {
            self.body.bytes(&[0x45])?; // i32.eqz
        }
        // A delayed store is still observable on both exits from A.
        self.exit_if(region.taken(), Exit::Taken, edge.delayed)?;
        self.exhausted()?;
        self.exit_if(region.fallthrough(), Exit::Budget, edge.delayed)?;

        if edge.forward {
            self.body.bytes(&[0x20, 0]) // local.get 0
        } else {
            self.operand(region.second().source())
        }
    }

    fn exit_if(&mut self, target: Address, reason: Exit, delayed: Option<Register>) -> Result {
        self.body.bytes(&[0x04, 0x40])?;
        if let Some(reg) = delayed {
            self.commit_first(reg)?;
        }
        self.exit(target, reason)?;
        self.body.bytes(&[0x0b])
    }
}
