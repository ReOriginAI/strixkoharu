mod graph;
mod loader;
mod packages;

use std::{fmt::Display, hash::Hash, path::PathBuf};

use anyhow::Result;

use crate::{Backend, Device, Hardware};
use graph::{Component, Plan};
use packages::{Diffusion, Llama};

pub use packages::Torch;

mod sealed {
    pub trait Sealed {}
}

/// An immutable package managed by Koharu's runtime store.
#[allow(async_fn_in_trait)]
pub trait Package: sealed::Sealed + Copy + Display + Send + Sync + 'static {
    async fn install(self) -> Result<PathBuf>;
}

pub(crate) trait RuntimePackage: Package + std::fmt::Debug + Eq + Hash {
    const NAME: &'static str;

    fn dependencies(self, _hardware: &Hardware) -> Result<Vec<Component>> {
        Ok(Vec::new())
    }

    async fn activate(self) -> Result<()>;

    fn label(self) -> String {
        format!("{} {self}", Self::NAME)
    }
}

pub(crate) trait DiscoverablePackage: RuntimePackage {
    fn discover(hardware: &Hardware) -> Option<Self>;
}

/// A process-wide runtime capability requested by a consumer.
#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
pub enum Feature {
    Torch,
    Llama,
    Diffusion,
}

/// A discovered, dependency-ordered runtime plan.
#[derive(Debug)]
pub struct Runtime {
    plan: Plan,
    hardware: Hardware,
}

impl Runtime {
    pub fn discover(features: impl IntoIterator<Item = Feature>) -> Result<Self> {
        let features = features.into_iter().collect::<Vec<_>>();
        let hardware = Hardware::discover();
        let requested = match std::env::var("KOHARU_BACKEND").as_deref() {
            Ok("auto") | Err(std::env::VarError::NotPresent) => None,
            Ok("rocm") => Some(Backend::Rocm),
            Ok("vulkan") => Some(Backend::Vulkan),
            _ => anyhow::bail!("KOHARU_BACKEND must be auto, rocm or vulkan"),
        };
        tracing::info!(?requested, devices = ?hardware.devices, "discovered compute devices");
        for candidate in hardware.candidates() {
            if let Some(required) = &requested
                && candidate.device().is_none_or(|d| &d.backend != required)
            {
                continue;
            }
            if let Some(plan) = Self::plan(&features, &candidate)? {
                return Ok(Self {
                    plan,
                    hardware: candidate,
                });
            }
        }
        anyhow::bail!("no device supports backend {requested:?} with runtime features {features:?}")
    }

    fn plan(features: &[Feature], hardware: &Hardware) -> Result<Option<Plan>> {
        let mut plan = Plan::default();
        let mut previous = None;

        for feature in features {
            let Some(node) = (match feature {
                Feature::Torch => plan.require::<Torch>(hardware)?,
                Feature::Llama => plan.require::<Llama>(hardware)?,
                Feature::Diffusion => plan.require::<Diffusion>(hardware)?,
            }) else {
                return Ok(None);
            };
            if let Some(previous) = previous
                && previous != node
            {
                plan.sequence(previous, node);
            }
            previous = Some(node);
        }
        Ok(Some(plan))
    }

    /// Installs and activates packages, then returns the process-wide device.
    #[tracing::instrument(skip_all)]
    pub async fn initialize(self) -> Result<Device> {
        let device = self.hardware.device().cloned().unwrap_or_else(Device::cpu);
        self.plan.initialize(device).await
    }
}
