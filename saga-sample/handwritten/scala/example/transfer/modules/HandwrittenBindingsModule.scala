// Handwritten DI bindings isolation zone for example.transfer.
// BootstrapModule automatically loads this module via installOptionalModule.
// GeneratedBindingsModule provides default bindings for Computations (L2 -> *Impl, L1-only -> Noop), ReadSide/ProjectionModule, ToolGates, Effects, *Impl handlers, and SagaCoordinatorBootstrap.
// Override or add custom infrastructure / DomainService bindings below; truthsrc generate-v2 will never overwrite this file.
package example.transfer.modules

import com.google.inject.AbstractModule

final class HandwrittenBindingsModule extends AbstractModule {
  override def configure(): Unit = {
    install(new GeneratedBindingsModule())
  }
}
