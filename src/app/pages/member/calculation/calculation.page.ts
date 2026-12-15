import { Component, OnDestroy, OnInit, QueryList, ViewChildren } from '@angular/core';
import { FormControl, FormGroup, Validators, FormBuilder, FormArray } from '@angular/forms';
import { AlertController, IonInput } from '@ionic/angular';
import { CalculationOption, CalculationProduct, CalculationService } from 'src/app/providers/calculation.service';
import { CountryService } from 'src/app/providers/country.service';
import { Router } from '@angular/router';
import { PieceRule } from 'src/app/interfaces/size';
import { InquiryDraft, InquirySize } from 'src/app/interfaces/quote-inquiry';
import { Subject } from 'rxjs';
import { finalize, take, takeUntil } from 'rxjs/operators';
import { CalculationStateService } from 'src/app/providers/calculation-state.service';
import { UiFeedbackService } from 'src/app/providers/ui-feedback.service';

@Component({
  selector: "app-calculation",
  templateUrl: "./calculation.page.html",
  styleUrls: ["./calculation.page.scss"],
})
export class CalculationPage implements OnInit, OnDestroy {
  productOptions: CalculationProduct[] = [];
  filterStatus: 'loading' | 'ready' | 'error' = 'loading';
  calculateMode = "1";
  countryList: Array<any> = [];
  pieceTemplateRules: Array<any> = [];
  modeOfTransportList: CalculationOption[] = [];
  priceRuleTemplateInfoList: Array<any> = [];
  countrySearch: Array<any> = [];
  selectedCountry: any;
  showCountryList: boolean = false;
  hasCountryValidationError: boolean = false;
  selectRuleIds: Array<number> = [];
  public myForm: FormGroup;
  private viewRevision = 0;
  private readonly leavePage$ = new Subject<void>();
  private readonly destroy$ = new Subject<void>();

  readonly inquiryText = new FormControl('', { nonNullable: true });
  inquiryOpen = false;
  parsing = false;
  calculating = false;
  inquiryError = '';
  private returningFromResults = false;
  // 整票和单件沿用服务端请求模型的最低重量，单位为 kg。
  private readonly weightValidators = [Validators.required, Validators.min(0.0001)];
  private inquiryPieceCount: number | null = null;
  private pendingInquiry: InquiryDraft | null = null;
  private readonly cancelParsing$ = new Subject<void>();

  private autoOpenPending = false;

  ionViewDidEnter() {
    // 从报价或预报返回时保留本票表单，直接修改即可重新查价。
    this.autoOpenPending = !this.returningFromResults;
    this.returningFromResults = false;
    this.tryOpenInquiry();
  }

  // Ionic 会缓存页面，国家和产品也可能在入场动画结束后才加载完成。
  private tryOpenInquiry() {
    if (this.autoOpenPending && this.countryList.length && this.filterStatus === 'ready' && !this.calculating) {
      this.openInquiry();
    }
  }

  openInquiry() {
    this.autoOpenPending = false;
    if (this.inquiryOpen) return;
    this.inquiryError = '';
    this.inquiryText.reset();
    this.inquiryOpen = true;
  }

  closeInquiry() {
    this.cancelParsing$.next();
    this.inquiryOpen = false;
  }

  finishInquiryDismissal() {
    const draft = this.pendingInquiry;
    this.pendingInquiry = null;
    // 等输入弹层完全关闭再显示计价加载层，避免两个弹层同时管理页面焦点。
    if (draft) this.applyInquiry(draft);
  }

  ionViewWillLeave() {
    this.autoOpenPending = false;
    this.viewRevision++;
    this.leavePage$.next();
    this.pendingInquiry = null;
    this.closeInquiry();
  }

  inquiryKeydown(event: KeyboardEvent) {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && event.keyCode !== 229) {
      event.preventDefault();
      if (!event.repeat) this.parseInquiry();
    }
  }

  parseInquiry() {
    const text = this.inquiryText.value.trim();
    if (!text || text.length > 4000 || this.parsing || this.calculating) return;
    this.parsing = true;
    this.inquiryError = '';
    this.service.parseInquiry(text).pipe(takeUntil(this.cancelParsing$), takeUntil(this.destroy$),
      finalize(() => this.parsing = false)).subscribe({
      next: result => {
        if (!result?.Draft || !Array.isArray(result.Draft.Sizes)) {
          this.inquiryError = '未能识别查价信息，请重试或手动填写。';
          return;
        }
        this.pendingInquiry = result.Draft;
        this.inquiryOpen = false;
      },
      error: err => this.inquiryError = err.error?.Message || '未能识别查价信息，请重试或手动填写。'
    });
  }

  private applyInquiry(draft: InquiryDraft) {
    const countryMatched = this.applyInquiryCountry(draft.CountryName);
    this.calculationState.clearAll();
    this.inquiryPieceCount = Number.isInteger(draft.Piece) && draft.Piece > 0 ? draft.Piece : null;

    // 产品选择会刷新可选渠道，必须先选产品再匹配运输方式。
    const products = this.matchInquiryOptions(draft.ProductTypeNames, this.productOptions);
    this.myForm.get('ProductTypeIdList').setValue(products.ids);
    const channels = this.matchInquiryOptions(draft.ModeOfTransportNames, this.modeOfTransportList);
    const reviewExtras = this.applyInquiryExtras(draft, channels.ids);
    const reviewCargo = this.applyInquiryCargo(draft);

    // 即使某项有歧义，也要先填完其余条件，再决定是否自动查价。
    const requiresReview = draft.ReviewMessages?.length || !countryMatched || products.requiresReview
      || channels.requiresReview || reviewExtras || reviewCargo;
    if (!requiresReview && this.canSubmit) {
      void this.doCalculate();
    }
  }

  private applyInquiryCountry(countryName: string | null): boolean {
    const text = (value: string) => (value || '').trim().toUpperCase();
    const country = text(countryName);
    const matches = this.countryList.filter(item => {
      const name = text(item.Name);
      const space = name.indexOf(' ');
      return country && (name === country || text(item.Code) === country ||
        (space >= 0 && (name.slice(0, space) === country || name.slice(space + 1) === country)));
    });
    this.onCountryClear();
    if (matches.length !== 1) return false;
    this.setSelectedCountry(matches[0]);
    return true;
  }

  private applyInquiryExtras(draft: InquiryDraft, channels: number[]): boolean {
    const { sizes, requiresReview } = this.inquirySizes(draft.Sizes, draft.ActualWeight, draft.Piece);
    const hasExtras = !!(draft.PostalCode || draft.City || draft.DeclaredValue != null || draft.Sizes.length);
    this.calculateMode = hasExtras ? '2' : '1';
    const validDollars = draft.DeclaredValue != null && (draft.DeclaredCurrency || '').trim().toUpperCase() === 'USD'
      && draft.DeclaredValue >= 0;
    // 移动表单的 piece 控件决定规格行数，每行 Piece 才是该规格的实际件数。
    this.sizes.clear();
    this.addSizeRow();
    this.myForm.patchValue({
      piece: Math.max(1, sizes.length),
      isEditSize: !!sizes.length,
      postalCode: draft.PostalCode || '',
      city: draft.City || '',
      declaredValue: validDollars ? draft.DeclaredValue : null,
      ModeOfTransportIdList: channels
    });
    sizes.forEach((row, index) => {
      const group = this.sizes.at(index);
      group.markAllAsTouched();
      group.patchValue({
        Piece: this.inquiryInteger(row.Piece, 2147483647),
        Weight: row.Weight > 0 ? row.Weight : null,
        Length: this.inquiryInteger(row.Length, 999),
        Width: this.inquiryInteger(row.Width, 999),
        Height: this.inquiryInteger(row.Height, 999)
      });
    });
    const firstInvalid = this.sizes.controls.findIndex(group => group.invalid);
    this.openGroups = ['piece-' + Math.max(0, firstInvalid)];
    // 规格模式下也保存本票实重，客户切回按实重时可以继续使用。
    const sizeWeight = sizes.length && this.sizes.valid
      ? sizes.reduce((sum, row) => sum + row.Piece * row.Weight, 0) : 0;
    this.actualWeightControl.setValue(draft.ActualWeight > 0 ? draft.ActualWeight : sizeWeight || '');
    return requiresReview || (draft.DeclaredValue != null && !validDollars);
  }

  private applyInquiryCargo(draft: InquiryDraft): boolean {
    const cargo = (draft.ProductContentTypeName || '').trim().toUpperCase();
    if (cargo === 'DOC' || cargo === 'WPX') this.myForm.get('ProductContentType').setValue(cargo === 'DOC' ? '0' : '1');
    const prepaid = draft.ExcludesDutyPrepayment && this.priceRuleTemplateInfoList.find(
      rule => rule.Name === '关税预付' && this.isRuleChecked(rule.Id));
    // 货物属性会影响附加费。保留关税预付冲突项，由客户核对后手动查询。
    const hasAttributes = draft.CargoAttributeNames?.some(name => name.trim());
    if (hasAttributes) this.selectRuleIds = prepaid ? [prepaid.Id] : [];
    return !!(prepaid || hasAttributes);
  }

  // 校验和回填共用取值范围，超限的字段留空，供客户补填。
  private inquiryInteger(value: number | null, maximum: number): number | null {
    return Number.isInteger(value) && value > 0 && value <= maximum ? value : null;
  }

  private inquirySizes(rows: InquirySize[], weight: number, count: number) {
    if (rows.length > 100) return { sizes: [], requiresReview: true };
    let totalWeight = 0;
    let totalPieces = 0;
    let complete = true;
    for (const row of rows) {
      complete = complete && this.inquiryInteger(row.Piece, 2147483647) !== null && row.Weight > 0 &&
        [row.Length, row.Width, row.Height].every(n => this.inquiryInteger(n, 999) !== null);
      totalPieces += row.Piece;
      totalWeight += row.Weight * row.Piece;
    }
    // 单件和整票合计冲突时，不能让明细覆盖客户提供的整票实重。
    const weightMismatch = weight > 0 && Math.round(weight * 10000) !== Math.round(totalWeight * 10000);
    const countMismatch = count != null && totalPieces !== count;
    if (rows.length && complete && (weightMismatch || countMismatch)) {
      return { sizes: [], requiresReview: true };
    }
    const hasAttributes = rows.some(row => row.CargoAttributeNames?.some(name => name.trim()));
    return { sizes: rows, requiresReview: !complete || totalPieces > 100 || hasAttributes };
  }

  constructor(
    public countryProvider: CountryService,
    public formBuilder: FormBuilder,
    private router: Router,
    private alertController: AlertController,
    private calculationState: CalculationStateService,
    private readonly uiFeedback: UiFeedbackService,

    public service: CalculationService
  ) {
    this.myForm = this.formBuilder.group({
      ProductTypeIdList: this.formBuilder.nonNullable.control<number[]>([]),
      ModeOfTransportIdList: this.formBuilder.nonNullable.control<number[]>([]),
      ProductContentType: ["1", Validators.required],
      countryId: ["", Validators.required],
      actualWeight: ["", Validators.required],
      declaredValue: ["", Validators.min(0)],
      postalCode: [],
      city: [],
      isEditSize: [false],
      sizes: this.formBuilder.array([this.createSizeForm()]),
      piece: [1, [Validators.required, Validators.min(1), Validators.max(100), Validators.pattern(/^[0-9]+$/)]],
    });
  }
  ngOnInit(): void {
    this.myForm.get('ProductTypeIdList').valueChanges.pipe(takeUntil(this.destroy$)).subscribe(() => this.updateTransportOptions());
    this.loadFilterOptions();
    this.service.getPriceRuleTemplateInfoList().pipe(takeUntil(this.destroy$)).subscribe((res: any) => {
      this.priceRuleTemplateInfoList = Array.isArray(res) ? res : [];
    });
    this.service.GetPieceRuleTemplates().pipe(takeUntil(this.destroy$)).subscribe((res: any) => {
      this.pieceTemplateRules = Array.isArray(res) ? res : [];
      this.initializePieceRules();
    });
    this.countryProvider.getCoutryList().pipe(takeUntil(this.destroy$)).subscribe((res: any) => {
      const list = Array.isArray(res) ? res : [];
      this.countryList = list;
      this.countrySearch = list;
      this.tryOpenInquiry();
    });
    this.myForm.get("piece")?.valueChanges.pipe(takeUntil(this.destroy$)).subscribe((piece: number) => {
      if (!Number.isInteger(Number(piece)) || piece <= 0 || piece > 100) {
        return;
      }

      if (piece < this.sizes.length) {
        this.openGroups = ['piece-' + (piece - 1)];
        for (let i = this.sizes.length; i > piece; i--) {
          this.sizes.removeAt(i - 1);
        }
      } else if (piece > this.sizes.length) {
        const diff = piece - this.sizes.length;
        for (let i = 0; i < diff; i++) {
          this.addSizeRow();
        }
      }
    });
    this.myForm.get("isEditSize")?.valueChanges.pipe(takeUntil(this.destroy$)).subscribe((isEditSize: boolean) => {
      this.applyWeightMode(!!isEditSize);
    });

    this.applyWeightMode(false);
  }

  ngOnDestroy(): void {
    this.destroy$.next();
    this.destroy$.complete();
  }

  get mapNewPieceRules() {
    let templateRules = this.pieceTemplateRules.map(function (p) {
      let obj = new PieceRule();
      obj.ObjectName = p.ObjectName;
      obj.ObjectId = p.ObjectId;
      obj.Checked = p.Checked;
      return obj;
    });
    return templateRules;
  }

  private createSizeForm() {
    const dimensions = [Validators.required, Validators.min(1), Validators.max(999), Validators.pattern(/^[0-9]+$/)];
    return this.formBuilder.group({
      Piece: [1, [Validators.required, Validators.min(1), Validators.pattern(/^[0-9]+$/)]],
      Weight: [null, this.weightValidators],
      Length: [null, dimensions],
      Width: [null, dimensions],
      Height: [null, dimensions],
      PieceRules: [this.mapNewPieceRules],
      SeletedTemplateRules: [[]]
    });
  }

  private initializePieceRules() {
    this.sizes.controls.forEach((ctrl) => {
      ctrl.get("PieceRules")?.setValue(this.mapNewPieceRules, { emitEvent: false });
      ctrl.get("SeletedTemplateRules")?.setValue([], { emitEvent: false });
    });
  }

  loadFilterOptions() {
    this.filterStatus = 'loading';
    this.service.getCalculationProducts().pipe(takeUntil(this.destroy$)).subscribe({
      next: products => {
        this.productOptions = products;
        this.updateTransportOptions();
        this.filterStatus = 'ready';
        this.tryOpenInquiry();
      },
      error: () => this.filterStatus = 'error'
    });
  }

  private updateTransportOptions() {
    const selected: number[] = this.myForm.get('ProductTypeIdList').value;
    // 同一渠道可能属于多个产品，切换产品后保留仍然适用的已选渠道。
    const options = new Map<number, CalculationOption>();
    for (const product of this.productOptions) {
      if (!selected.length || selected.includes(product.Id)) {
        for (const channel of product.Transports) options.set(channel.Id, channel);
      }
    }
    this.modeOfTransportList = [...options.values()].sort((a, b) => a.Name.localeCompare(b.Name));
    const channels = this.myForm.get('ModeOfTransportIdList');
    channels.setValue(channels.value.filter((id: number) => options.has(id)));
  }

  private matchInquiryOptions(names: string[] | null, options: CalculationOption[]) {
    let requiresReview = false;
    const ids: number[] = [];
    for (const name of new Set((names || []).map(value => value.trim()).filter(value => value && value !== '不限'))) {
      const matches = options.filter(option => option.Name.trim().toUpperCase() === name.toUpperCase());
      if (matches.length === 1) {
        if (!ids.includes(matches[0].Id)) ids.push(matches[0].Id);
      } else {
        requiresReview = true;
      }
    }
    return { ids, requiresReview };
  }

  private applyWeightMode(isEditSize: boolean) {
    const actualWeightControl = this.myForm.get("actualWeight");
    // 精简模式仅折叠界面，只有明确切换计重方式才停用明细。

    const rowCount = this.myForm.get("piece");
    if (isEditSize) {
      rowCount.enable({ emitEvent: false });
      this.sizes.enable({ emitEvent: false });
      actualWeightControl?.clearValidators();
      actualWeightControl?.disable({ emitEvent: false });
    } else {
      rowCount.disable({ emitEvent: false });
      this.sizes.disable({ emitEvent: false });
      actualWeightControl?.setValidators(this.weightValidators);
      actualWeightControl?.enable({ emitEvent: false });
    }

    actualWeightControl?.updateValueAndValidity({ emitEvent: false });
    this.sizes.updateValueAndValidity({ emitEvent: false });
  }

  get sizes() {
    return this.myForm.get("sizes") as FormArray;
  }

  get countryControl() {
    return this.myForm.get("countryId");
  }

  get actualWeightControl() {
    return this.myForm.get("actualWeight");
  }

  get isCountryErrorVisible() {
    return this.hasCountryValidationError || (!!this.countryControl && this.countryControl.touched && !this.selectedCountry);
  }

  get isWeightErrorVisible() {
    return !!this.actualWeightControl && this.actualWeightControl.touched && this.actualWeightControl.invalid;
  }

  get canSubmit() {
    return !this.submitHint;
  }

  get isSizeMode() {
    return !!this.myForm.get("isEditSize")?.value;
  }

  get submitHint() {
    if (!this.selectedCountry) {
      return "请先选择有效国家";
    }
    if (this.isSizeMode && this.myForm.get('piece').invalid) {
      return '规格组数请填写 1 至 100 的整数';
    }
    if (this.isSizeMode && this.sizes.controls.reduce((sum, row) => sum + Number(row.get('Piece').value || 0), 0) > 100) {
      return '按件查价每票最多支持 100 件。';
    }
    if (this.isSizeMode && this.sizes.invalid) {
      return this.calculateMode === '1' ? '请展开补充信息，补齐规格或关闭按件填写' : '请补齐每组的件数、单件实重和长宽高';
    }
    if (this.myForm.get('declaredValue').invalid) {
      return '请在补充信息中填写非负的美元申报价值';
    }
    if (this.actualWeightControl?.enabled && this.actualWeightControl.invalid) {
      return "请输入有效重量";
    }
    if (this.myForm.invalid) {
      return "请完善必填信息后再计算";
    }
    return "";
  }

  private setSelectedCountry(item: any) {
    this.showCountryList = false;
    this.myForm.get("countryId")?.setValue(item.Name, { emitEvent: false });
    this.myForm.get("countryId")?.markAsTouched();
    this.selectedCountry = item;
    this.hasCountryValidationError = false;
  }

  onCountryFocus() {
    this.showCountryList = true;
  }

  filterCountryItems(ev: any) {
    const val = (
      ev?.detail?.value ??
      ev?.target?.value ??
      ev?.srcElement?.value ??
      ""
    ).toString();
    this.showCountryList = true;
    this.selectedCountry = null;
    this.hasCountryValidationError = false;
    if (val && val.trim() !== "") {
      this.countrySearch = this.countryList.filter(function (item) {
        return item.Name.toLowerCase().includes(val.toLowerCase());
      });
    } else {
      this.countrySearch = this.countryList;
    }
  }

  countryItemClick(item: any) {
    this.setSelectedCountry(item);
  }

  onCountryKeyup(event: KeyboardEvent) {
    if (event.key === 'Enter') {
      this.selectCountry();
    }
  }
  onCountryBlur() {
    this.myForm.get("countryId")?.markAsTouched();
    setTimeout(() => this.selectCountry(), 120);
  }

  onCountryClear() {
    this.countrySearch = this.countryList;
    this.selectedCountry = null;
    this.showCountryList = false;
    this.hasCountryValidationError = false;
    this.myForm.get("countryId")?.setValue("", { emitEvent: false });
  }

  selectCountry() {
    const inputCountry = (this.myForm.get("countryId")?.value || "").toString().trim();
    if (!inputCountry) {
      this.selectedCountry = null;
      this.showCountryList = false;
      this.hasCountryValidationError = true;
      return;
    }

    const exactMatch = this.countryList?.find(
      (item) => item.Name.toLowerCase() === inputCountry.toLowerCase()
    );

    if (exactMatch) {
      this.setSelectedCountry(exactMatch);
      return;
    }

    if (this.countrySearch?.length === 1) {
      this.setSelectedCountry(this.countrySearch[0]);
      return;
    }

    this.selectedCountry = null;
    this.hasCountryValidationError = true;
  }

  private setRuleChecked(item: any, checked: boolean) {
    if (checked) {
      if (!this.selectRuleIds.includes(item.Id)) {
        this.selectRuleIds = [...this.selectRuleIds, item.Id];
      }
      return;
    }

    this.selectRuleIds = this.selectRuleIds.filter((p) => p !== item.Id);
  }

  toggleRule(item: any) {
    this.setRuleChecked(item, !this.isRuleChecked(item.Id));
  }

  isRuleChecked(ruleId: number) {
    return this.selectRuleIds.includes(ruleId);
  }

  private buildPayload() {
    const form = this.myForm.getRawValue();
    // 仅提交计价字段。规格组数和包装选项列表属于页面状态，不能作为件数和已选属性提交。
    const sizes = this.isSizeMode ? this.sizes.controls.map(group => {
      const { Piece, Weight, Length, Width, Height, SeletedTemplateRules } = group.getRawValue();
      return { Piece, Weight, Length, Width, Height, SeletedTemplateRules };
    }) : [];
    const totalWeight = sizes.reduce((sum, row) => sum + row.Piece * row.Weight, 0);
    return {
      postalCode: (form.postalCode ?? '').trim(),
      city: (form.city ?? '').trim(),
      declaredValue: form.declaredValue ?? '',
      ProductTypeIdList: form.ProductTypeIdList.join(',') || '-1',
      ModeOfTransportIdList: form.ModeOfTransportIdList.join(',') || '0',
      ProductContentType: form.ProductContentType,
      countryId: this.selectedCountry?.Id,
      SeletedTemplateRules: this.selectRuleIds.slice(),
      actualWeight: sizes.length ? Math.round(totalWeight * 10000) / 10000 : form.actualWeight,
      piece: sizes.length ? sizes.reduce((sum, row) => sum + Number(row.Piece), 0) : 1,
      sizes
    };
  }

  async doCalculate() {
    if (!this.selectedCountry) {
      this.hasCountryValidationError = true;
      this.myForm.get("countryId")?.markAsTouched();
      const alert = await this.alertController.create({
        header: '信息不完整',
        message: '您输入的国家不正确，请重新输入',
        backdropDismiss: false,
        keyboardClose: false,
        buttons: [{ text: '确定', role: 'cancel' }],
      });
      await alert.present();
      return;
    }

    if (this.calculating || !this.canSubmit) return;
    this.calculating = true;
    const revision = this.viewRevision;
    const loading = await this.uiFeedback.presentLoading('正在计算报价，请稍候...');
    // Ionic 会缓存查价页，离开后到达的报价不能把客户带回结果页。
    if (revision !== this.viewRevision) {
      this.calculating = false;
      await this.uiFeedback.dismissLoading(loading);
      return;
    }

    const payload = this.buildPayload();
    // 规格模式统计本次提交的明细，按实重时优先采用该票识别出的总件数。
    const forecastPieces = payload.sizes.length
      ? payload.piece
      : this.inquiryPieceCount ?? 1;
    this.service
      .calculate(payload)
      .pipe(
        takeUntil(this.leavePage$),
        takeUntil(this.destroy$),
        finalize(() => {
          this.calculating = false;
          this.uiFeedback.dismissLoading(loading);
        })
      )
      .subscribe({
        next: async (res) => {
          if (Array.isArray(res) && res.length > 0) {
            const selectedRules = this.priceRuleTemplateInfoList.filter(rule => payload.SeletedTemplateRules.includes(rule.Id))
              .map(rule => rule.Name as string);
            this.calculationState.forecastParameters = { country: payload.countryId, type: payload.ProductContentType,
              weight: payload.actualWeight,
              piece: forecastPieces, postal: payload.postalCode || '',
              value: payload.declaredValue ?? '', prepaid: Number(selectedRules.includes('关税预付')),
              separate: Number(selectedRules.includes('单独报关')), vat: Number(selectedRules.includes('开专票')),
              battery: selectedRules.find(code => ['PI966', 'PI967', 'PI969', 'PI970'].includes(code)) || '' };
            this.calculationState.setCalculationResults(res);
            this.calculationState.clearCurrentDetail();
            this.returningFromResults = true;
            this.router.navigateByUrl('/member/calculation/calculation-list');
            return;
          }

          await this.uiFeedback.presentToast('当前条件未能找到合适报价，请修改条件重试', 1800, 'middle', 'member-theme-toast');
        },
        error: async () => {
          await this.uiFeedback.presentToast('计算请求失败，请检查网络后重试', 1800, 'middle', 'member-theme-toast', 'danger');
        },
      });
  }

  submitFromFooter() {
    this.myForm.markAllAsTouched();
    this.selectCountry();
    if (!this.canSubmit) {
      return;
    }
    this.doCalculate();
  }

  private updatePieceRules(pieceIndex: number, ruleIndex: number, checked: boolean) {
    const sizeControl = this.sizes.at(pieceIndex);
    const pieceRules = ((sizeControl.get("PieceRules")?.value || []) as Array<any>).map((rule, index) => {
      if (index === ruleIndex) {
        return { ...rule, Checked: checked };
      }
      return rule;
    });
    const selectedTemplateRules = pieceRules
      .filter((rule) => !!rule.Checked)
      .map((rule) => rule.ObjectId);

    sizeControl.get("PieceRules")?.setValue(pieceRules);
    sizeControl.get("SeletedTemplateRules")?.setValue(selectedTemplateRules);
  }

  togglePieceRule(pieceIndex: number, ruleIndex: number) {
    const checked = !this.sizes.value[pieceIndex].PieceRules[ruleIndex].Checked;
    this.updatePieceRules(pieceIndex, ruleIndex, checked);
  }

  @ViewChildren('unitWeight') unitWeights: QueryList<IonInput>;
  openGroups: string[] = ['piece-0'];

  get sizeSummary(): string {
    if (!this.isSizeMode) return '';
    if (this.myForm.get('piece').invalid || this.sizes.invalid) return '规格待补齐';
    let pieces = 0;
    let weight = 0;
    let volume = 0;
    for (const row of this.sizes.controls) {
      const size = row.value;
      pieces += Number(size.Piece);
      weight += size.Piece * size.Weight;
      volume += size.Piece * size.Length * size.Width * size.Height;
    }
    if (pieces > 100) return '合计超过 100 件，请调整';
    return pieces + ' 件 · ' + Math.round(weight * 10000) / 10000 + ' kg · ' + Number((volume / 1000000).toFixed(6)) + ' m³';
  }

  get extraSummary(): string {
    const { postalCode, city, declaredValue } = this.myForm.value;
    const amount = declaredValue != null && declaredValue !== '' ? declaredValue + ' USD' : '';
    return [postalCode && '邮编 ' + postalCode, city, amount, this.sizeSummary].filter(Boolean).join(' · ');
  }

  private resetPieceRows() {
    this.sizes.clear();
    this.addSizeRow();
    this.myForm.patchValue({ piece: 1, isEditSize: false });
    this.openGroups = ['piece-0'];
  }

  clearExtras() {
    this.resetPieceRows();
    this.myForm.patchValue({ postalCode: '', city: '', declaredValue: '' });
  }

  sizePreview(pieceIndex: number) {
    const sizeGroup = this.sizes.at(pieceIndex);
    const weight = sizeGroup.get("Weight")?.value || "-";
    const length = sizeGroup.get("Length")?.value || "-";
    const width = sizeGroup.get("Width")?.value || "-";
    const height = sizeGroup.get("Height")?.value || "-";

    return `${sizeGroup.get("Piece").value || "-"} 件 · ${weight} kg/件 · ${length}×${width}×${height} cm`;
  }

  addSizeRow() {
    this.sizes.push(this.createSizeForm());
  }

  addSize(copyIndex?: number) {
    const index = this.sizes.length;
    if (index >= 100) return;
    this.myForm.get('piece').setValue(index + 1);
    if (copyIndex !== undefined) {
      const source = this.sizes.at(copyIndex).getRawValue();
      // 复制独立的属性勾选状态，编辑新组不会影响原组。
      this.sizes.at(index).patchValue({
        ...source, PieceRules: source.PieceRules.map((rule: PieceRule) => ({ ...rule })),
        SeletedTemplateRules: [...source.SeletedTemplateRules]
      });
    }
    this.openGroups = ['piece-' + index];
    this.unitWeights.changes.pipe(take(1), takeUntil(this.destroy$)).subscribe(() => {
      void this.unitWeights.last?.setFocus();
    });
  }

  removeSize(index: number) {
    if (this.sizes.length === 1) {
      this.resetPieceRows();
      return;
    }
    this.sizes.removeAt(index);
    this.myForm.get('piece').setValue(this.sizes.length);
    this.openGroups = ['piece-' + Math.min(index, this.sizes.length - 1)];
  }

  segmentChanged(ev: CustomEvent) {
    this.showCountryList = false;
    this.hasCountryValidationError = false;
    this.calculateMode = ev.detail.value as string;
  }
}
