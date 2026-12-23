# Architecture

## Stopping physical conversions

The model page and workbench use one Stop confirmation and send the same diagram cancellation request. The server requests a stop asynchronously, interrupts in-flight work and assembles completed steps into the physical diagram. The job records the remaining tables as not converted yet. The diagram can be ready for inspection while the conversion job is stopped. Continue resumes the same job without rerunning finished steps.
