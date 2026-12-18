# Use the same zlib-ng as the core. Do not pull another zlib into the link.
CFLAGS := -sSUPPORT_LONGJMP=wasm $(subst -s USE_ZLIB=1,,$(CFLAGS)) -I$(DOLPHIN_BUILD)/Externals/zlib-ng/zlib-ng
# The stock OpenAL make rule forces full Asyncify. Only the outer lifecycle
# calls suspend with JSPI. Keep RetroArch's animation frame callback synchronous.
DEFINES := $(filter-out -DEMSCRIPTEN_ASYNCIFY -DEMSCRIPTEN_FULL_ASYNCIFY,$(DEFINES))
$(RARCH_OBJ): $(lastword $(MAKEFILE_LIST))
.PHONY: frontend
frontend: $(RARCH_OBJ)
	$(file >$(OUT)/frontend.rsp,$(RARCH_OBJ))
	$(file >$(OUT)/exports.txt,$(EXPORTED_FUNCTIONS))
	$(file >$(OUT)/runtime.txt,$(EXPORTS))
	@echo "Built $(words $(RARCH_OBJ)) RetroArch objects"

$(OBJDIR)/runloop.o: $(OUT)/runloop.c
$(OBJDIR)/retroarch.o: $(OUT)/retroarch.c
$(OBJDIR)/runloop.o $(OBJDIR)/retroarch.o:
	@mkdir -p $(dir $@)
	$(Q)$(CC) $(CFLAGS) $(DEFINES) -c -o $@ $(OUT)/$(notdir $(@:.o=.c))

$(OBJDIR)/frontend/drivers/platform_emulatorjs.o: $(OUT)/platform_emulatorjs.c
$(OBJDIR)/input/drivers/emulatorjs_input.o: $(OUT)/emulatorjs_input.c
$(OBJDIR)/audio/drivers/openal.o: $(OUT)/openal.c $(OUT)/../emulatorjs/platform/openal.h $(OUT)/../emulatorjs/platform/pacing.h $(OUT)/../emulatorjs/platform/browser.h
$(OBJDIR)/frontend/drivers/platform_emulatorjs.o $(OBJDIR)/input/drivers/emulatorjs_input.o $(OBJDIR)/audio/drivers/openal.o:
	@mkdir -p $(dir $@)
	$(Q)$(CC) $(CFLAGS) $(DEFINES) -iquote $(dir $(patsubst $(OBJDIR)/%,%,$@)) -iquote $(OUT)/../emulatorjs -c -o $@ $(OUT)/$(notdir $(@:.o=.c))
