import { SignUp } from '@clerk/nextjs';
import { PRODUCT_NAME } from '@/lib/brand';

export default function Page() {
  return (
    <div className="center">
      <div>
        <h1 style={{ fontSize: 22, textAlign: 'center', margin: '0 0 16px' }}>{PRODUCT_NAME}</h1>
        <SignUp />
      </div>
    </div>
  );
}
