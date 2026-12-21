// Isolated demo data for the public /demo page and the landing-page mock
// cards. Everything here is invented, clearly labelled «بيانات توضيحية»
// wherever it is rendered, and never touches the database or Google.
// Names are generic role labels, not real people or customers.

export const DEMO_LABEL = 'بيانات توضيحية';

export interface DemoEmployeeStep {
  title: string;
  detail: string;
}

export const demoEmployeeJourney: DemoEmployeeStep[] = [
  {
    title: 'الموظف يسجل مطالبة',
    detail: 'يصوّر فاتورة العميل، والنظام يقرأ بياناتها بـOCR ويجهّز المطالبة في ثوانٍ.',
  },
  {
    title: 'العميل يكتب تقييمه على Google',
    detail: 'طلب صادق من غير أي مقابل مقابل عدد نجوم معين، التزامًا بسياسة Google.',
  },
  {
    title: 'المطابقة تتم تلقائيًا',
    detail: 'النظام يزامن التقييمات ويطابقها مع المطالبة، والنقاط تُحتسب مرة واحدة فقط.',
  },
];

export interface DemoManagerDecision {
  id: string;
  branch: string;
  reason: string;
  confidence: string;
  status: string;
}

export const demoManagerQueue: DemoManagerDecision[] = [
  {
    id: 'demo-decision-1',
    branch: 'فرع توضيحي أ',
    reason: 'اسم العميل في التقييم قريب من اسم الفاتورة لكن مش مطابق تمامًا.',
    confidence: 'ثقة متوسطة',
    status: 'بانتظار قرار المدير',
  },
  {
    id: 'demo-decision-2',
    branch: 'فرع توضيحي ب',
    reason: 'مطالبتان لنفس رقم الفاتورة — النظام منع التكرار ورفع الحالة للمراجعة.',
    confidence: 'ثقة منخفضة',
    status: 'بانتظار قرار المدير',
  },
  {
    id: 'demo-decision-3',
    branch: 'فرع توضيحي أ',
    reason: 'تقييم سلبي جديد يحتاج متابعة من الإدارة.',
    confidence: 'تنبيه',
    status: 'تنبيه داخل التطبيق',
  },
];

export interface DemoRoiStat {
  label: string;
  value: string;
  hint: string;
}

// Invented, round, clearly-labelled figures — illustration of the panel
// shape only, never a performance claim.
export const demoRoiStats: DemoRoiStat[] = [
  { label: 'تقييمات مؤكدة (توضيحي)', value: '١٢٠', hint: 'مثال لشكل اللوحة فقط' },
  { label: 'مطالبات مطابقة (توضيحي)', value: '٩٦', hint: 'مثال لشكل اللوحة فقط' },
  { label: 'حالات بانتظار مراجعة (توضيحي)', value: '٧', hint: 'تروح لقائمة قرارات المدير' },
  { label: 'مكافآت محسوبة (توضيحي)', value: 'جاهزة للتصدير', hint: 'payroll وExcel من نفس البيانات' },
];

export const demoBranchRows = [
  { branch: 'فرع توضيحي أ', matched: '٥٤', pending: '٤' },
  { branch: 'فرع توضيحي ب', matched: '٤٢', pending: '٣' },
];
